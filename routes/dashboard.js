// ============================================================================
// backend/routes/dashboard.js
// Rôle : Calculer 100 % des statistiques financières et opérationnelles côté
//        backend (source unique de vérité pour le Dashboard ET le futur Agent IA).
// Formule comptable officielle :
//   Bénéfice Net = Cash encaissé (Payment)
//                - Paiements fournisseurs (AccountPayment)
//                - Coûts directs (Subscription.unit_cost des services DIRECT)
//                - Dépenses annexes (Expense)
// ============================================================================

import express from 'express';
import prisma from '../db.js';

const router = express.Router();

/**
 * Formate une Date en clé mensuelle triable "YYYY-MM" (ex: "2026-12").
 */
function toMonthKey(dateInput) {
  const d = new Date(dateInput);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * GET /api/dashboard/overview
 * Query params optionnels :
 *   - ?period=global    : cumule toutes les données depuis le début
 *   - ?month=2026-12    : filtre les KPIs sur un mois précis (YYYY-MM)
 *   - (aucun paramètre) : filtre par défaut sur le mois en cours
 */
router.get('/overview', async (req, res) => {
  try {
    const userId = req.user.id;
    const { period, month } = req.query;

    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const in7Days = new Date(startOfToday);
    in7Days.setDate(in7Days.getDate() + 7);
    in7Days.setHours(23, 59, 59, 999);

    // 1. Synchronisation rapide des abonnements expirés avant calcul
    await prisma.subscription.updateMany({
      where: {
        user_id: userId,
        deleted_at: null,
        status: 'ACTIVE',
        end_date: { lt: startOfToday },
      },
      data: { status: 'EXPIRED' },
    });

    // 2. Détermination de la période sélectionnée pour les KPIs
    const currentMonthKey = toMonthKey(now);
    const isGlobal = period === 'global';
    const selectedMonthKey = !isGlobal ? (month || currentMonthKey) : null;

    // Fonction utilitaire pour vérifier si une date appartient à la période choisie
    const inSelectedPeriod = (dateInput) => {
      if (isGlobal) return true;
      return toMonthKey(dateInput) === selectedMonthKey;
    };

    // 3. Chargement parallèle de toutes les données actives de l'utilisateur
    const [services, accounts, subscriptions, payments, accountPayments, expenses] =
      await Promise.all([
        prisma.service.findMany({
          where: { user_id: userId, deleted_at: null },
        }),
        prisma.account.findMany({
          where: { user_id: userId, deleted_at: null },
          include: {
            service: { select: { id: true, name: true, color: true } },
            profiles: { where: { deleted_at: null }, select: { id: true, max_slots: true } },
          },
        }),
        prisma.subscription.findMany({
          where: { user_id: userId, deleted_at: null },
          include: {
            client: { select: { id: true, name: true, whatsapp_number: true } },
            service: { select: { id: true, name: true, type: true, color: true } },
            profile: {
              select: {
                id: true,
                name: true,
                account_id: true,
                account: { select: { id: true, label: true, email: true } },
              },
            },
          },
        }),
        prisma.payment.findMany({
          where: { user_id: userId, deleted_at: null },
          include: {
            subscription: {
              select: {
                service_id: true,
                profile: { select: { account_id: true } },
              },
            },
          },
        }),
        prisma.accountPayment.findMany({
          where: { user_id: userId, deleted_at: null },
          include: {
            account: { select: { id: true, service_id: true } },
          },
        }),
        prisma.expense.findMany({
          where: { user_id: userId, deleted_at: null },
        }),
      ]);

    // ------------------------------------------------------------------------
    // 4. CALCUL DES KPIs FINANCIERS SUR LA PÉRIODE CHOISIE
    // ------------------------------------------------------------------------
    const periodPayments = payments.filter((p) => inSelectedPeriod(p.paid_at));
    const periodAccountPayments = accountPayments.filter((ap) => inSelectedPeriod(ap.paid_at));
    const periodExpenses = expenses.filter((e) => inSelectedPeriod(e.date));
    const periodSubs = subscriptions.filter((s) => inSelectedPeriod(s.start_date));

    // Cash réellement encaissé + ventilation par canal (MTN MoMo, Orange Money, Cash...)
    let cashCollected = 0;
    const cashByMethod = {
      MTN_MOMO: 0,
      ORANGE_MONEY: 0,
      CASH: 0,
      CARD: 0,
      OTHER: 0,
    };
    periodPayments.forEach((p) => {
      cashCollected += p.amount;
      if (cashByMethod[p.method] !== undefined) {
        cashByMethod[p.method] += p.amount;
      }
    });

    // Chiffre d'affaires facturé (somme des prix négociés sur la période)
    const billedRevenue = periodSubs.reduce((sum, s) => sum + s.agreed_price, 0);

    // Coûts fournisseurs réels (AccountPayment) + coûts unitaires DIRECT (forfaits Orange...)
    const providerCosts = periodAccountPayments.reduce((sum, ap) => sum + ap.amount, 0);
    const directCosts = periodSubs.reduce((sum, s) => sum + (s.unit_cost || 0), 0);
    const operatingExpenses = periodExpenses.reduce((sum, e) => sum + e.amount, 0);

    const totalExpenses = providerCosts + directCosts + operatingExpenses;
    const netProfit = cashCollected - totalExpenses;

    // Créances totales à encaisser (toutes périodes confondues sur les abonnements non soldés)
    const unpaidSubs = subscriptions.filter(
      (s) => s.payment_status === 'PENDING' || s.payment_status === 'PARTIAL'
    );
    const unpaidTotal = unpaidSubs.reduce(
      (sum, s) => sum + Math.max(0, s.agreed_price - s.amount_paid),
      0
    );

    // ------------------------------------------------------------------------
    // 5. INDICATEURS OPÉRATIONNELS & URGENCES
    // ------------------------------------------------------------------------
    const activeSubs = subscriptions.filter(
      (s) => s.status === 'ACTIVE' && new Date(s.end_date) >= startOfToday
    );
    const activeClientsCount = new Set(activeSubs.map((s) => s.client_id)).size;

    // Taux de renouvellement (part des ventes issues d'un renouvellement)
    const renewedCount = subscriptions.filter((s) => Boolean(s.renewed_from_id)).length;
    const renewalRate =
      subscriptions.length > 0 ? Math.round((renewedCount / subscriptions.length) * 100) : 0;

    // Abonnements arrivant à expiration dans les 7 prochains jours
    const expiringSoon = activeSubs
      .filter((s) => {
        const end = new Date(s.end_date);
        return end >= startOfToday && end <= in7Days;
      })
      .sort((a, b) => new Date(a.end_date) - new Date(b.end_date));

    // Comptes fournisseurs ACTIFS à renouveler dans les 7 prochains jours (jamais les PAUSED)
    const accountsToRenew = accounts
      .filter((a) => {
        if (a.status !== 'ACTIVE' || !a.next_renewal_date) return false;
        const next = new Date(a.next_renewal_date);
        return next <= in7Days;
      })
      .map(({ password_encrypted, gmail_password_encrypted, card_info_encrypted, ...safe }) => safe)
      .sort((a, b) => new Date(a.next_renewal_date) - new Date(b.next_renewal_date));

    // ------------------------------------------------------------------------
    // 6. RENTABILITÉ PAR SERVICE (Streaming vs Forfaits Directs)
    // ------------------------------------------------------------------------
    const byService = services.map((service) => {
      const revenue = periodPayments
        .filter((p) => p.subscription?.service_id === service.id)
        .reduce((sum, p) => sum + p.amount, 0);

      const costsAccounts = periodAccountPayments
        .filter((ap) => ap.account?.service_id === service.id)
        .reduce((sum, ap) => sum + ap.amount, 0);

      const costsDirect = periodSubs
        .filter((s) => s.service_id === service.id)
        .reduce((sum, s) => sum + (s.unit_cost || 0), 0);

      const activeCount = activeSubs.filter((s) => s.service_id === service.id).length;

      return {
        service_id: service.id,
        name: service.name,
        type: service.type,
        color: service.color,
        active_subscriptions: activeCount,
        revenue,
        cost: costsAccounts + costsDirect,
        profit: revenue - (costsAccounts + costsDirect),
      };
    });

    // ------------------------------------------------------------------------
    // 7. RENTABILITÉ PAR COMPTE FOURNISSEUR (détecte les comptes déficitaires)
    // ------------------------------------------------------------------------
    const byAccount = accounts
      .filter((a) => a.status !== 'EXPIRED')
      .map((acc) => {
        const revenue = periodPayments
          .filter((p) => p.subscription?.profile?.account_id === acc.id)
          .reduce((sum, p) => sum + p.amount, 0);

        const cost = periodAccountPayments
          .filter((ap) => ap.account_id === acc.id)
          .reduce((sum, ap) => sum + ap.amount, 0);

        const activeClientsOnAccount = activeSubs.filter(
          (s) => s.profile?.account_id === acc.id
        ).length;

        const totalCapacity = acc.profiles.reduce((sum, p) => sum + (p.max_slots || 0), 0);

        return {
          account_id: acc.id,
          label: acc.label || acc.email,
          email: acc.email,
          service_name: acc.service?.name,
          status: acc.status,
          active_subscriptions: activeClientsOnAccount,
          total_capacity: totalCapacity || null,
          revenue,
          cost,
          profit: revenue - cost,
        };
      })
      .sort((a, b) => a.profit - b.profit); // Les comptes les moins rentables en premier !

    // ------------------------------------------------------------------------
    // 8. ÉVOLUTION MENSUELLE GLOBALE (pour les graphiques Recharts)
    // ------------------------------------------------------------------------
    const monthlyMap = {};
    const ensureMonth = (key) => {
      if (!monthlyMap[key]) {
        monthlyMap[key] = {
          month: key,
          cash_collected: 0,
          provider_costs: 0,
          direct_costs: 0,
          operating_expenses: 0,
          total_expenses: 0,
          net_profit: 0,
        };
      }
      return monthlyMap[key];
    };

    payments.forEach((p) => {
      ensureMonth(toMonthKey(p.paid_at)).cash_collected += p.amount;
    });
    accountPayments.forEach((ap) => {
      ensureMonth(toMonthKey(ap.paid_at)).provider_costs += ap.amount;
    });
    subscriptions.forEach((s) => {
      if (s.unit_cost) {
        ensureMonth(toMonthKey(s.start_date)).direct_costs += s.unit_cost;
      }
    });
    expenses.forEach((e) => {
      ensureMonth(toMonthKey(e.date)).operating_expenses += e.amount;
    });

    const evolution = Object.values(monthlyMap)
      .map((m) => {
        m.total_expenses = m.provider_costs + m.direct_costs + m.operating_expenses;
        m.net_profit = m.cash_collected - m.total_expenses;
        return m;
      })
      .sort((a, b) => a.month.localeCompare(b.month));

    res.json({
      period: isGlobal ? 'global' : selectedMonthKey,
      kpis: {
        cash_collected: cashCollected,
        billed_revenue: billedRevenue,
        unpaid_total: unpaidTotal,
        unpaid_count: unpaidSubs.length,
        provider_costs: providerCosts,
        direct_costs: directCosts,
        operating_expenses: operatingExpenses,
        total_expenses: totalExpenses,
        net_profit: netProfit,
        active_clients_count: activeClientsCount,
        active_subscriptions_count: activeSubs.length,
        renewal_rate: renewalRate,
      },
      cash_by_method: cashByMethod,
      by_service: byService,
      by_account: byAccount,
      expiring_soon: expiringSoon,
      accounts_to_renew: accountsToRenew,
      evolution,
    });
  } catch (error) {
    console.error('[GET /dashboard/overview] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du calcul du tableau de bord." });
  }
});

export default router;