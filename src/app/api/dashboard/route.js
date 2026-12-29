export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { supabase } from '@/lib/supabase';
import { getAuthenticatedUser, unauthorizedResponse } from '@/lib/auth';
import { getCairoDateParts, getCairoMidnightUtc } from '@/lib/cairoTime';

export async function GET(req) {
  const user = await getAuthenticatedUser(req);
  if (!user) return unauthorizedResponse();
  try {
    const { searchParams } = new URL(req.url);
    const cycleOffset = parseInt(searchParams.get('cycleOffset') || '0', 10);
    const requestedHistoryPage = parseInt(searchParams.get('historyPage') || '1', 10);
    const historyPage = Number.isFinite(requestedHistoryPage) ? Math.max(1, requestedHistoryPage) : 1;
    const requestedHistoryPageSize = parseInt(searchParams.get('historyPageSize') || '100', 10);
    const historyPageSize = Number.isFinite(requestedHistoryPageSize) ? Math.min(200, Math.max(1, requestedHistoryPageSize)) : 100;
    const requestedHistoryFilter = searchParams.get('historyFilter') || 'all';
    const historyFilter = ['all', 'all_time', 'today', 'week', 'month'].includes(requestedHistoryFilter) ? requestedHistoryFilter : 'all';
    const historySearch = (searchParams.get('historySearch') || '').trim().toLowerCase();
    const now = new Date();
    const cairoNow = getCairoDateParts(now);
    const cycleStartDay = 20;

    // 1. Calculate Base Cycle (Offset = 0) in Africa/Cairo time
    let baseMonth = cairoNow.month;
    let baseYear = cairoNow.year;
    if (cairoNow.day < cycleStartDay) {
      baseMonth -= 1;
      if (baseMonth < 0) {
        baseMonth = 11;
        baseYear -= 1;
      }
    }

    const ownerEmail = process.env.OWNER_EMAIL || process.env.PRIMARY_OWNER_EMAIL || '';
    const isOwner = Boolean(ownerEmail && user.email && user.email.toLowerCase() === ownerEmail.toLowerCase());
    const ownerAliases = (process.env.OWNER_ALIASES || '').split(',').map(s => s.trim()).filter(Boolean);

    // Ensure user has a persistent webhook token
    let userWebhookToken = null;
    try {
      const { data: tokenRecord } = await supabase
        .from('user_webhook_tokens')
        .select('token')
        .eq('user_id', user.id)
        .maybeSingle();

      if (tokenRecord?.token) {
        userWebhookToken = tokenRecord.token;
      } else {
        const newToken = 'usr_' + crypto.randomBytes(16).toString('hex');
        const { data: insertedToken } = await supabase
          .from('user_webhook_tokens')
          .insert([{ user_id: user.id, token: newToken }])
          .select('token')
          .maybeSingle();
        userWebhookToken = insertedToken?.token || newToken;
      }
    } catch (tokenErr) {
      console.warn('Webhook token retrieval warning:', tokenErr.message);
    }// Helper to calculate cycle start/end dates and formatted label
    function getCycleBounds(offset) {
      let m = baseMonth + offset;
      let y = baseYear;
      while (m < 0) { m += 12; y -= 1; }
      while (m > 11) { m -= 12; y += 1; }

      let nextM = m + 1;
      let nextY = y;
      if (nextM > 11) { nextM = 0; nextY += 1; }

      // Cycle boundaries align to 00:00:00 Africa/Cairo (automatically handling EET UTC+2 & EEST UTC+3 DST).
      const start = getCairoMidnightUtc(y, m, cycleStartDay);
      const end = getCairoMidnightUtc(nextY, nextM, cycleStartDay);

      const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
      const shortYear = String(nextY).slice(-2);
      const label = `${monthNames[m]} / ${monthNames[nextM]} '${shortYear}`;

      return { start, end, label, startMonth: m, startYear: y, endMonth: nextM, endYear: nextY };
    }

    const currentBounds = getCycleBounds(0);
    const prevCurrentBounds = getCycleBounds(-1);
    const targetBounds = getCycleBounds(cycleOffset);
    const prevTargetBounds = getCycleBounds(cycleOffset - 1);
    const nextBounds = getCycleBounds(1);

    const isCurrent = cycleOffset === 0;
    const isNext = cycleOffset > 0;
    const isPast = cycleOffset < 0;

    // 2. Fetch Categories (Scoped to user_id, with owner aliases for primary owner)
    let catQuery = supabase
      .from('categories')
      .select('id, name, planned_amount, sort_order')
      .order('sort_order', { ascending: true });

    if (isOwner) {
      const ownerConds = [`user_id.eq.${user.id}`, 'user_id.is.null'];
      if (ownerAliases.length > 0) ownerConds.push(`user_id.in.(${ownerAliases.join(',')})`);
      catQuery = catQuery.or(ownerConds.join(','));
    } else {
      catQuery = catQuery.eq('user_id', user.id);
    }

    let { data: categories, error: catError } = await catQuery;
    if (catError) throw catError;

    let { data: smsRules, error: smsRulesError } = await supabase.from('user_sms_rules').select('*').eq('user_id', user.id).order('priority', { ascending: true }).order('created_at', { ascending: true });
    if (smsRulesError) { console.warn('SMS rules retrieval warning:', smsRulesError.message); smsRules = []; }

    // Auto-provision initial categories for new non-owner accounts only
    if (!isOwner && (!categories || categories.length === 0)) {
      const defaultCategories = [
        { user_id: user.id, name: 'Food & Dining', planned_amount: 0, sort_order: 1 },
        { user_id: user.id, name: 'Groceries & Supermarket', planned_amount: 0, sort_order: 2 },
        { user_id: user.id, name: 'Transportation & Fuel', planned_amount: 0, sort_order: 3 },
        { user_id: user.id, name: 'Bills & Utilities', planned_amount: 0, sort_order: 4 },
        { user_id: user.id, name: 'Housing & Rent', planned_amount: 0, sort_order: 5 },
        { user_id: user.id, name: 'Shopping & Personal', planned_amount: 0, sort_order: 6 },
        { user_id: user.id, name: 'Health & Medical', planned_amount: 0, sort_order: 7 },
        { user_id: user.id, name: 'Debt & Credit Card', planned_amount: 0, sort_order: 8 },
        { user_id: user.id, name: 'Savings & Investments', planned_amount: 0, sort_order: 9 },
        { user_id: user.id, name: 'Uncategorized', planned_amount: 0, sort_order: 10 }
      ];
      const { data: seeded, error: seedErr } = await supabase.from('categories').insert(defaultCategories).select();
      if (!seedErr && seeded) {
        categories = seeded;
      } else {
        categories = defaultCategories.map((c, i) => ({ id: `temp-${i}`, ...c }));
      }
    }

    // 3. Fetch Transactions (Scoped to user_id, with owner aliases for primary owner)
    let txQuery = supabase
      .from('transactions')
      .select('id, kind, amount, source_or_merchant, note, transaction_date, is_carried_forward, category_id, categories(name)')
      .order('transaction_date', { ascending: false });

    if (isOwner) {
      const ownerConds = [`user_id.eq.${user.id}`, 'user_id.is.null'];
      if (ownerAliases.length > 0) ownerConds.push(`user_id.in.(${ownerAliases.join(',')})`);
      txQuery = txQuery.or(ownerConds.join(','));
    } else {
      txQuery = txQuery.eq('user_id', user.id);
    }
    // Current/filtered views and the four historical summaries only need the
    // target cycle plus five preceding cycles. Keep all-time history explicit
    // so the common dashboard request does not load the entire table.
    if (historyFilter !== 'all_time') {
      txQuery = txQuery.gte('transaction_date', getCycleBounds(cycleOffset - 5).start.toISOString());
    }

    let { data: allTransactions, error: txError } = await txQuery;
    if (txError) throw txError;

    // Auto-heal companion duplicate transactions within a 3-minute window (e.g. carrier receipt + bank card SMS)
    if (allTransactions && allTransactions.length > 0) {
      const genericMerchants = ['wallet payment', 'bank card', 'bank transaction', 'mobile wallet', 'bank notification', 'pos purchase', 'purchase'];
      const isSplitTx = (row) => /^split\s*\|/i.test(String(row?.note || '').trim());
      const duplicateIdsToDelete = [];
      const keptTransactions = [];

      for (const tx of allTransactions) {
        // Never auto-delete intentional split transactions (e.g. equal 50/50 splits share merchant, timestamp & amount).
        if (tx.kind !== 'outgoing' || isSplitTx(tx) || duplicateIdsToDelete.includes(tx.id)) {
          if (!duplicateIdsToDelete.includes(tx.id)) keptTransactions.push(tx);
          continue;
        }

        const txTime = new Date(tx.transaction_date).getTime();
        const normMerchant = (tx.source_or_merchant || '').toLowerCase().trim();
        const isGeneric = genericMerchants.some(g => normMerchant.includes(g));

        let isDuplicate = false;
        for (const kept of keptTransactions) {
          if (kept.kind !== 'outgoing' || isSplitTx(kept)) continue;
          if (Math.abs(Number(kept.amount) - Number(tx.amount)) > 0.001) continue;

          const keptTime = new Date(kept.transaction_date).getTime();
          if (Math.abs(txTime - keptTime) <= 3 * 60 * 1000) {
            const normKept = (kept.source_or_merchant || '').toLowerCase().trim();
            const isKeptGeneric = genericMerchants.some(g => normKept.includes(g));
            const isSubstring = (normKept.length > 3 && normMerchant.includes(normKept)) ||
                                (normMerchant.length > 3 && normKept.includes(normMerchant));

            if (normKept === normMerchant || isSubstring || isGeneric || isKeptGeneric) {
              // Found a companion duplicate! Keep the more specific merchant name
              if (isKeptGeneric && !isGeneric) {
                kept.source_or_merchant = tx.source_or_merchant;
                supabase.from('transactions').update({ source_or_merchant: tx.source_or_merchant }).eq('id', kept.id).then();
              }
              duplicateIdsToDelete.push(tx.id);
              isDuplicate = true;
              break;
            }
          }
        }

        if (!isDuplicate) {
          keptTransactions.push(tx);
        }
      }

      if (duplicateIdsToDelete.length > 0) {
        console.log(`[Dashboard] Auto-cleaning ${duplicateIdsToDelete.length} companion duplicate transactions:`, duplicateIdsToDelete);
        await supabase.from('transactions').delete().in('id', duplicateIdsToDelete).eq('user_id', user.id);
        allTransactions = keptTransactions;
      }
    }

    // 4. Calculate Current Active Cycle Debt & Credit Card Rollover
    // We compute this from the real current active cycle (offset = 0)
    let currentDebtPlanned = 0;
    let currentDebtPaid = 0;

    const debtCatObj = categories.find(c => c.name.toLowerCase() === 'debt' || c.name.toLowerCase() === 'credit card');
    if (debtCatObj) {
      currentDebtPlanned = Number(debtCatObj.planned_amount) || 0;
    }

    allTransactions.forEach(t => {
      const tDate = new Date(t.transaction_date);
      const isFromCurrent = tDate >= currentBounds.start && tDate < currentBounds.end && !t.is_carried_forward;
      const isCarriedIntoCurrent = tDate >= prevCurrentBounds.start && tDate < prevCurrentBounds.end && t.is_carried_forward;
      const inCurrentCycle = isFromCurrent || isCarriedIntoCurrent;

      if (inCurrentCycle && t.kind === 'outgoing') {
        // If assigned to Debt category -> repayment toward current debt
        if (debtCatObj && t.category_id === debtCatObj.id) {
          currentDebtPaid += Number(t.amount);
        }
      }
    });

    const unpaidDebtRemainder = Math.max(0, currentDebtPlanned - currentDebtPaid);
    const nextCycleDebtTarget = unpaidDebtRemainder;

    const debtSummary = {
      plannedDebt: currentDebtPlanned,
      paidDebt: currentDebtPaid,
      unpaidRemainder: unpaidDebtRemainder,
      isFullyPaid: currentDebtPaid >= currentDebtPlanned && currentDebtPlanned > 0,
      nextCycleDebtTarget: nextCycleDebtTarget
    };

    // 5. Build Category Map for the Target Cycle
    const catMap = {};
    let totalPlanned = 0;

    categories.forEach(c => {
      let plannedAmount = Number(c.planned_amount) || 0;
      // If previewing NEXT cycle (offset = 1), dynamically plug in the calculated debt target!
      if (isNext && debtCatObj && c.id === debtCatObj.id) {
        plannedAmount = nextCycleDebtTarget;
      }

      catMap[c.id] = {
        row: c.id,
        name: c.name,
        planned: plannedAmount,
        actual: 0,
        remaining: plannedAmount,
        sort_order: c.sort_order ?? 0
      };

      if (c.name !== 'Uncategorized') {
        totalPlanned += plannedAmount;
      }
    });

    // 6. Process Transactions for the Target Cycle
    const outgoing = [];
    const incoming = [];
    let totalActual = 0;
    let totalIncome = 0;
    let uncatActual = 0;
    let todayTotal = 0;
    let todayIncome = 0;

    // Explicit waterfall accumulators for rock-solid carry-forward tracking
    let grossCycleIncome = 0;
    let grossCycleActual = 0;
    let carriedOutIncomeTotal = 0;
    let carriedOutActualTotal = 0;
    let carriedInIncomeTotal = 0;
    let carriedInActualTotal = 0;
    const carriedInTransactions = [];
    const carriedOutTransactions = [];

    allTransactions.forEach(t => {
      const tDate = new Date(t.transaction_date);
      const isToday = getCairoDateParts(tDate).dateStr === cairoNow.dateStr;
      const isCarried = !!t.is_carried_forward;

      const isInTargetCycle = tDate >= targetBounds.start && tDate < targetBounds.end;
      const isFromPrevTargetCycle = tDate >= prevTargetBounds.start && tDate < prevTargetBounds.end;

      let inScope = false;
      let countInCalculations = false;
      let isCarryingToNext = false;
      let isCarriedFromPrev = false;

      if (isInTargetCycle) {
        inScope = true;
        if (t.kind === 'outgoing') {
          grossCycleActual += Number(t.amount);
        } else {
          grossCycleIncome += Number(t.amount);
        }

        if (isCarried) {
          // Pinned in this target cycle to carry forward to the next cycle -> do not count in this cycle's calculations
          countInCalculations = false;
          isCarryingToNext = true;
          if (t.kind === 'outgoing') {
            carriedOutActualTotal += Number(t.amount);
          } else {
            carriedOutIncomeTotal += Number(t.amount);
          }
        } else {
          countInCalculations = true;
          isCarryingToNext = false;
        }
      } else if (isFromPrevTargetCycle && isCarried) {
        // Originated in the immediately preceding cycle and pinned to carry into this cycle!
        inScope = true;
        countInCalculations = true; // Active & counted in this target cycle
        isCarryingToNext = false;   // It belongs to this target cycle, NOT automatically carrying to future cycles
        isCarriedFromPrev = true;
        if (t.kind === 'outgoing') {
          carriedInActualTotal += Number(t.amount);
        } else {
          carriedInIncomeTotal += Number(t.amount);
        }
      }

      if (inScope) {
        const catName = (t.category_id && catMap[t.category_id])
          ? catMap[t.category_id].name
          : (t.categories ? (Array.isArray(t.categories) ? t.categories[0]?.name : t.categories.name) : null);

        const txPayload = {
          row: t.id,
          kind: t.kind,
          source: t.source_or_merchant,
          date: new Date(t.transaction_date).toLocaleString(),
          timestamp: t.transaction_date,
          amount: Number(t.amount),
          note: t.note,
          category: catName,
          is_carried_forward: isCarryingToNext,
          carried_from_prev: isCarriedFromPrev
        };

        if (isCarryingToNext) {
          carriedOutTransactions.push(txPayload);
        } else if (isCarriedFromPrev) {
          carriedInTransactions.push(txPayload);
        }

        if (t.kind === 'outgoing') {
          if (countInCalculations) {
            if (t.category_id && catMap[t.category_id]) {
              catMap[t.category_id].actual += Number(t.amount);
              catMap[t.category_id].remaining -= Number(t.amount);
            } else {
              uncatActual += Number(t.amount);
            }

            totalActual += Number(t.amount);
            if (isCurrent && isToday) todayTotal += Number(t.amount);
          }
          outgoing.push(txPayload);
        } else {
          if (countInCalculations) {
            totalIncome += Number(t.amount);
            if (isCurrent && isToday) todayIncome += Number(t.amount);
          }
          incoming.push(txPayload);
        }
      }
    });

    // 7. Calculate Redefined Metrics
    // Net Balance: Total Income - Total Actual Spending (Live Cash in Hand)
    const netBalance = totalIncome - totalActual;
    // Available: Planned Budget - Actual Spending (Unspent Budget Allowance)
    const available = totalPlanned - totalActual;
    // Probable Savings: Total Income - Planned Budget (Projected Savings if plan kept)
    const probableSavings = totalIncome - totalPlanned;

    // Commitments: Sum of only positive remaining values
    const returnCategories = categories.map(c => catMap[c.id]).filter(Boolean);
    if (uncatActual > 0) {
      const existingUncat = returnCategories.find(c => c.name === 'Uncategorized');
      if (existingUncat) {
        existingUncat.actual += uncatActual;
        existingUncat.remaining -= uncatActual;
      } else {
        returnCategories.push({
          row: 'uncategorized',
          name: 'Uncategorized',
          planned: 0,
          actual: uncatActual,
          remaining: -uncatActual,
          sort_order: 9999
        });
      }
    }

    const commitments = returnCategories.reduce((sum, c) => sum + Math.max(0, c.remaining), 0);

    // Days Left calculation for the target cycle
    const midnightNow = getCairoMidnightUtc(cairoNow.year, cairoNow.month, cairoNow.day);
    let daysLeft = 0;
    if (isCurrent) {
      daysLeft = Math.max(0, Math.round((targetBounds.end - midnightNow) / (1000 * 60 * 60 * 24)));
    } else if (isPast) {
      daysLeft = 0;
    } else {
      daysLeft = Math.round((targetBounds.end - targetBounds.start) / (1000 * 60 * 60 * 24));
    }

    // Historical cycle archives summary for Insights
    const historicalCycles = [];
    for (let i = 1; i <= 4; i++) {
      const hBounds = getCycleBounds(cycleOffset - i);
      const hPrevBounds = getCycleBounds(cycleOffset - i - 1);
      let hOut = 0;
      let hInc = 0;
      const hCats = {};

      allTransactions.forEach(t => {
        const tDate = new Date(t.transaction_date);
        const isCarried = !!t.is_carried_forward;
        const isInHCycle = tDate >= hBounds.start && tDate < hBounds.end;
        const isFromHPrevCycle = tDate >= hPrevBounds.start && tDate < hPrevBounds.end;

        let inHCalc = false;
        if (isInHCycle) {
          if (!isCarried) inHCalc = true; // Exclude if forwarded out to subsequent cycle
        } else if (isFromHPrevCycle && isCarried) {
          inHCalc = true; // Include because forwarded into this past cycle
        }

        if (inHCalc) {
          if (t.kind === 'outgoing') {
            hOut += Number(t.amount);
            const cname = (t.category_id && catMap[t.category_id])
              ? catMap[t.category_id].name
              : 'Uncategorized';
            hCats[cname] = (hCats[cname] || 0) + Number(t.amount);
          } else {
            hInc += Number(t.amount);
          }
        }
      });

      historicalCycles.unshift({
        label: hBounds.label,
        start: hBounds.start.toISOString(),
        end: hBounds.end.toISOString(),
        income: hInc,
        outgoing: hOut,
        categories: hCats
      });
    }

    const carriedTransactions = isNext ? carriedInTransactions : carriedOutTransactions;

    const allFormattedHistoryItems = (allTransactions || []).map(t => {
      const catName = (t.category_id && catMap[t.category_id])
        ? catMap[t.category_id].name
        : (t.categories ? (Array.isArray(t.categories) ? t.categories[0]?.name : t.categories.name) : 'Uncategorized');

      const tDate = new Date(t.transaction_date);
      const isInTargetCycle = tDate >= targetBounds.start && tDate < targetBounds.end;
      const isFromPrevTargetCycle = tDate >= prevTargetBounds.start && tDate < prevTargetBounds.end;
      const isCarried = !!t.is_carried_forward;

      let isCarryingToNext = false;
      let isCarriedFromPrev = false;

      if (isInTargetCycle && isCarried) {
        isCarryingToNext = true;
      } else if (isFromPrevTargetCycle && isCarried) {
        isCarriedFromPrev = true;
      }

      return {
        row: t.id,
        kind: t.kind,
        source: t.source_or_merchant,
        date: new Date(t.transaction_date).toLocaleString(),
        timestamp: t.transaction_date,
        amount: Number(t.amount),
        note: t.note,
        category: catName,
        is_carried_forward: isCarryingToNext,
        carried_from_prev: isCarriedFromPrev
      };
    });

    let filteredHistoryItems;
    // Default history view strictly to Current Cycle transactions ([...outgoing, ...incoming])
    if (historyFilter === 'all_time') {
      filteredHistoryItems = allFormattedHistoryItems;
    } else if (historyFilter === 'today') {
      filteredHistoryItems = [...outgoing, ...incoming].filter(item => {
        const date = new Date(item.timestamp);
        return getCairoDateParts(date).dateStr === cairoNow.dateStr;
      });
    } else if (historyFilter === 'week') {
      const cairoWeekday = new Date(Date.UTC(cairoNow.year, cairoNow.month, cairoNow.day)).getUTCDay();
      const weekStartAnchor = new Date(Date.UTC(cairoNow.year, cairoNow.month, cairoNow.day - cairoWeekday));
      const startOfWeek = getCairoMidnightUtc(
        weekStartAnchor.getUTCFullYear(),
        weekStartAnchor.getUTCMonth(),
        weekStartAnchor.getUTCDate()
      );
      filteredHistoryItems = [...outgoing, ...incoming].filter(item => new Date(item.timestamp) >= startOfWeek);
    } else {
      // Default: Only transactions from current cycle
      filteredHistoryItems = [...outgoing, ...incoming];
    }
    if (historySearch) {
      const cleanSearch = historySearch.replace(/,/g, '').trim();
      filteredHistoryItems = filteredHistoryItems.filter(item => {
        const amtStr = String(item.amount || '');
        const amtFmt = Number(item.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const haystack = [item.source, item.note, item.category, amtStr, amtFmt].map(value => String(value || '').toLowerCase());
        return haystack.some(value => value.includes(historySearch) || (cleanSearch && value.includes(cleanSearch)));
      });
    }
    const historyItems = filteredHistoryItems.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    const historyTotal = historyItems.length;
    const historyStart = (historyPage - 1) * historyPageSize;
    const historyPageItems = historyItems.slice(historyStart, historyStart + historyPageSize);
    const pagedOutgoing = historyPageItems.filter(item => item.kind === 'outgoing');
    const pagedIncoming = historyPageItems.filter(item => item.kind === 'incoming');
    const attentionTransactions = outgoing.filter(t => (!t.category || t.category.trim() === '' || t.category === 'Uncategorized') && !t.is_carried_forward);

    return NextResponse.json({
      cycle: {
        label: targetBounds.label,
        offset: cycleOffset,
        isCurrent,
        isNext,
        isPast,
        startDate: targetBounds.start.toISOString(),
        endDate: targetBounds.end.toISOString(),
        daysLeft
      },
      dashboard: {
        outgoing: pagedOutgoing,
        incoming: pagedIncoming,
        attentionTransactions,
        history: {
          page: historyPage,
          pageSize: historyPageSize,
          total: historyTotal,
          hasMore: historyStart + historyPageItems.length < historyTotal
        },
        categories: categories.map(c => c.name),
        todayTotal,
        todayIncome,
        historyCycles: historicalCycles,
        debtSummary,
        carriedTransactions,
        carriedBreakdown: {
          carriedIn: carriedInTransactions,
          carriedOut: carriedOutTransactions,
          carriedInIncomeTotal,
          carriedInActualTotal,
          carriedOutIncomeTotal,
          carriedOutActualTotal,
          grossCycleIncome,
          grossCycleActual,
          effectiveIncome: totalIncome,
          effectiveActual: totalActual
        }
      },
      budget: {
        metrics: {
          netBalance,        // Total Income - Actual
          available,         // Planned - Actual
          planned: totalPlanned,
          actual: totalActual,
          income: totalIncome,
          commitments,       // Sum of positive remaining
          probableSavings,   // Total Income - Planned
          days: daysLeft
        },
        categories: returnCategories
      },
      webhookToken: userWebhookToken,
      smsRules: smsRules || []
    }, {
      headers: {
        'Cache-Control': 'private, no-cache, no-store, must-revalidate'
      }
    });

  } catch (err) {
    console.error('Dashboard Error:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
