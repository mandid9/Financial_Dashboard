import webpush from 'web-push';
import { supabase } from '@/lib/supabase';
import { getCairoDateParts, getCairoMidnightUtc } from '@/lib/cairoTime';

function usableEnvValue(value) {
  if (!value || value.includes('[SENSITIVE]')) return '';
  return value.trim();
}

const VAPID_PUBLIC_KEY = usableEnvValue(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY);
const VAPID_PRIVATE_KEY = usableEnvValue(process.env.VAPID_PRIVATE_KEY);
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || (process.env.OWNER_EMAIL ? `mailto:${process.env.OWNER_EMAIL}` : 'mailto:contact@localdomain');

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  } catch (e) {
    console.warn('VAPID setup warning:', e.message);
  }
}

/**
 * Send a notification payload to registered subscriptions in Supabase.
 * Optionally filter by userId for strict multi-user privacy.
 */
export async function sendPushToAll(payload, targetUserId = null) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.log('Push notifications skipped: VAPID keys not configured in environment.');
    return { success: true, count: 0, total: 0, vapidMissing: true };
  }

  try {
    let query = supabase.from('push_subscriptions').select('*');
    if (targetUserId) {
      query = query.eq('user_id', targetUserId);
    }

    const { data: dbSubs, error } = await query;
    if (error || !dbSubs || dbSubs.length === 0) {
      let debugRows = [];
      if (!error && targetUserId) {
        const { data: anySubs } = await supabase
          .from('push_subscriptions')
          .select('user_id, created_at')
          .limit(5);
        debugRows = (anySubs || []).map(s => ({ owned: s.user_id != null, at: s.created_at }));
      }
      return { success: true, count: 0, total: 0, debugRows };
    }

    const payloadStr = JSON.stringify(payload);
    let successCount = 0;
    const errors = [];

    for (const sub of dbSubs) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payloadStr);
        successCount++;
      } catch (err) {
        console.error('Failed to send push to device:', sub.endpoint, err.message);
        const rawBody = typeof err.body === 'string' ? err.body : (err.body ? JSON.stringify(err.body) : '');
        errors.push({
          endpoint: String(sub.endpoint).slice(-16),
          statusCode: err.statusCode || null,
          message: err.message,
          body: String(rawBody || '').slice(0, 300)
        });
        const permanent = err.statusCode === 404 ||
          err.statusCode === 410 ||
          (err.statusCode === 403 && /invalid jwt|unauthorizedregistration|invalid.*subscription/i.test(String(rawBody)));
        if (permanent) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        }
      }
    }

    return { success: true, count: successCount, total: dbSubs.length, errors };
  } catch (err) {
    console.error('sendPush Error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Evaluate all 4 custom rules and send corresponding alerts for a user.
 */
export async function evaluateAndDispatchTriggers(forceDaily = false, targetUserId = null) {
  try {
    const cairoNow = getCairoDateParts(new Date());
    const cycleStartDay = 20;
    let cycleMonth = cairoNow.month;
    let cycleYear = cairoNow.year;
    if (cairoNow.day < cycleStartDay) {
      cycleMonth -= 1;
      if (cycleMonth < 0) { cycleMonth = 11; cycleYear -= 1; }
    }

    let nextM = cycleMonth + 1;
    let nextY = cycleYear;
    if (nextM > 11) { nextM = 0; nextY += 1; }

    const currentCycleStart = getCairoMidnightUtc(cycleYear, cycleMonth, cycleStartDay);
    const currentCycleEnd = getCairoMidnightUtc(nextY, nextM, cycleStartDay);

    let prevM = cycleMonth - 1;
    let prevY = cycleYear;
    if (prevM < 0) { prevM = 11; prevY -= 1; }
    const prevCycleStart = getCairoMidnightUtc(prevY, prevM, cycleStartDay);

    let catQuery = supabase.from('categories').select('id, name, planned_amount');
    let txQuery = supabase
      .from('transactions')
      .select('kind, amount, transaction_date, is_carried_forward, category_id')
      .gte('transaction_date', prevCycleStart.toISOString())
      .lt('transaction_date', currentCycleEnd.toISOString());
    if (targetUserId) {
      catQuery = catQuery.eq('user_id', targetUserId);
      txQuery = txQuery.eq('user_id', targetUserId);
    }

    const { data: categories } = await catQuery;
    const { data: allTransactions } = await txQuery;

    if (!categories || !allTransactions) return;

    let totalSpent = 0;
    let totalPlanned = 0;
    const catSpentMap = {};

    categories.forEach(c => {
      totalPlanned += Number(c.planned_amount) || 0;
      catSpentMap[c.id] = { name: c.name, planned: Number(c.planned_amount) || 0, spent: 0 };
    });

    let uncategorizedCount = 0;
    let uncategorizedTotal = 0;

    allTransactions.forEach(t => {
      const tDate = new Date(t.transaction_date);
      const isFromCurrent = tDate >= currentCycleStart && tDate < currentCycleEnd && !t.is_carried_forward;
      const isCarriedIntoCurrent = tDate >= prevCycleStart && tDate < currentCycleStart && t.is_carried_forward;

      if (isFromCurrent || isCarriedIntoCurrent) {
        if (t.kind === 'outgoing') {
          const amt = Number(t.amount) || 0;
          totalSpent += amt;

          if (t.category_id && catSpentMap[t.category_id]) {
            catSpentMap[t.category_id].spent += amt;
          } else {
            uncategorizedCount++;
            uncategorizedTotal += amt;
          }
        }
      }
    });

    // Rule 1: Category Budget 90%
    for (const catId in catSpentMap) {
      const cat = catSpentMap[catId];
      if (cat.planned > 0 && cat.spent >= 0.9 * cat.planned) {
        const pct = Math.round((cat.spent / cat.planned) * 100);
        await sendPushToAll({
          title: `⚠️ Budget Alert: ${cat.name}`,
          body: `You've used ${pct}% of your ${cat.name} budget (EGP ${cat.spent.toLocaleString()} / ${cat.planned.toLocaleString()}).`,
          icon: '/icon.svg',
          url: '/index.html'
        }, targetUserId);
      }
    }

    // Rule 2: Uncategorized Prompt
    if (uncategorizedCount > 0) {
      await sendPushToAll({
        title: `🏷️ Review ${uncategorizedCount} Uncategorized Expense${uncategorizedCount > 1 ? 's' : ''}`,
        body: `EGP ${uncategorizedTotal.toLocaleString()} needs a category. Tap to organize.`,
        icon: '/icon.svg',
        url: '/index.html'
      }, targetUserId);
    }

    // Rule 3: 5 Days Left Check
    const diffDays = Math.ceil((currentCycleEnd - now) / (1000 * 60 * 60 * 24));
    if (diffDays === 5 && forceDaily) {
      const remaining = Math.max(0, totalPlanned - totalSpent);
      await sendPushToAll({
        title: `⏳ 5 Days Left in Cycle`,
        body: `EGP ${remaining.toLocaleString()} remaining in your budget until reset.`,
        icon: '/icon.svg',
        url: '/index.html'
      }, targetUserId);
    }

    // Rule 4: Cycle Summary (1 day before cycle ends)
    if (diffDays === 1 && forceDaily) {
      const surplus = totalPlanned - totalSpent;
      const statusText = surplus >= 0
        ? `Surplus of EGP ${surplus.toLocaleString()} 🎉`
        : `Deficit of EGP ${Math.abs(surplus).toLocaleString()} ⚠️`;

      await sendPushToAll({
        title: `📊 Cycle Summary`,
        body: `Cycle resets tomorrow. Spent: EGP ${totalSpent.toLocaleString()} (${statusText}).`,
        icon: '/icon.svg',
        url: '/index.html'
      }, targetUserId);
    }

  } catch (err) {
    console.error('Trigger Evaluation Error:', err);
  }
}
