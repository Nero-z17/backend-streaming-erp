// ============================================================================
// backend/routes/telegramAlerts.js
// Rôle : Alertes automatiques Telegram V2 (déclenchées par cron externe avec
//        CRON_SECRET).
// Améliorations V2 :
//   - Multi-utilisateurs (ignore les comptes DEMO)
//   - Anti-spam : n'alerte sur les expirés que depuis < 7 jours
//   - Nouvelle section : Impayés en cours (PENDING / PARTIAL)
//   - Comptes fournisseurs : uniquement ACTIVE (jamais PAUSED ni corbeille)
//     et aucun numéro de carte complet envoyé sur Telegram
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { decrypt } from '../utils/crypto.js';

const router = express.Router();

/**
 * Vérifie que l'appel provient bien de ton cron autorisé (query ?secret=... ou header x-cron-secret).
 */
function checkCronSecret(req, res) {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  if (!secret || secret !== process.env.CRON_SECRET) {
    res.status(401).json({ error: "Accès refusé : CRON_SECRET manquant ou incorrect." });
    return false;
  }
  return true;
}

/**
 * Découpe automatiquement un long texte en morceaux de <= 3800 caractères
 * et envoie chaque bloc à Telegram (avec fallback texte brut si Markdown échoue).
 */
async function sendTelegramChunks(botToken, chatId, blocks) {
  const chunks = [];
  let current = '';

  for (const block of blocks) {
    if (current.length + block.length > 3800) {
      chunks.push(current);
      current = `*(Suite...)*\n\n${block}`;
    } else {
      current += block;
    }
  }
  if (current) chunks.push(current);

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

  for (const text of chunks) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'Markdown',
        disable_web_page_preview: true,
      }),
    });

    if (!res.ok) {
      // Fallback sans Markdown si un nom de client contient un caractère spécial (_, *, [)
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
      });
    }
  }
}

/**
 * GET /api/alertes-telegram/daily
 * Route unique (remplace /subscriptions et /accounts) qui envoie le rapport
 * complet du jour : expirations à venir, expirés récents (< 7j), impayés,
 * et comptes fournisseurs ACTIFS à renouveler.
 */
router.get('/daily', async (req, res) => {
  if (!checkCronSecret(req, res)) return;

  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    // On récupère tous les vrais utilisateurs (jamais les comptes DEMO)
    const users = await prisma.user.findMany({
      where: { role: { not: 'DEMO' } },
    });

    const summary = [];

    for (const user of users) {
      // Résolution du bot Telegram : priorité aux paramètres de l'utilisateur, sinon .env (OWNER)
      const botToken = user.telegram_bot_token_encrypted
        ? decrypt(user.telegram_bot_token_encrypted)
        : user.role === 'OWNER'
          ? process.env.TELEGRAM_BOT_TOKEN
          : null;
      const chatId =
        user.telegram_chat_id || (user.role === 'OWNER' ? process.env.TELEGRAM_CHAT_ID : null);

      if (!botToken || !chatId) continue;

      // Mise à jour des statuts expirés pour cet utilisateur
      await prisma.subscription.updateMany({
        where: {
          user_id: user.id,
          deleted_at: null,
          status: 'ACTIVE',
          end_date: { lt: today },
        },
        data: { status: 'EXPIRED' },
      });

      const limitDate = new Date(today);
      limitDate.setDate(limitDate.getDate() + (user.alert_days_before || 3));
      limitDate.setHours(23, 59, 59, 999);

      const accountsLimit = new Date(today);
      accountsLimit.setDate(accountsLimit.getDate() + 7);
      accountsLimit.setHours(23, 59, 59, 999);

      const [expiringSoon, recentlyExpired, unpaidSubs, accountsToRenew] = await Promise.all([
        // 1. Abonnements actifs qui expirent bientôt
        prisma.subscription.findMany({
          where: {
            user_id: user.id,
            deleted_at: null,
            status: 'ACTIVE',
            end_date: { gte: today, lte: limitDate },
          },
          include: { client: true, service: true, profile: { include: { account: true } } },
          orderBy: { end_date: 'asc' },
        }),
        // 2. Expirés récents uniquement (< 7 jours) -> fini le spam infini de la V1 !
        prisma.subscription.findMany({
          where: {
            user_id: user.id,
            deleted_at: null,
            status: 'EXPIRED',
            end_date: { gte: sevenDaysAgo, lt: today },
          },
          include: { client: true, service: true },
          orderBy: { end_date: 'desc' },
        }),
        // 3. Impayés en cours
        prisma.subscription.findMany({
          where: {
            user_id: user.id,
            deleted_at: null,
            payment_status: { in: ['PENDING', 'PARTIAL'] },
          },
          include: { client: true, service: true },
          orderBy: { start_date: 'asc' },
        }),
        // 4. Comptes fournisseurs ACTIFS à renouveler sous 7 jours
        prisma.account.findMany({
          where: {
            user_id: user.id,
            deleted_at: null,
            status: 'ACTIVE',
            next_renewal_date: { lte: accountsLimit },
          },
          include: { service: true },
          orderBy: { next_renewal_date: 'asc' },
        }),
      ]);

      // Si rien à signaler pour cet utilisateur, on n'envoie pas de message vide
      if (
        expiringSoon.length === 0 &&
        recentlyExpired.length === 0 &&
        unpaidSubs.length === 0 &&
        accountsToRenew.length === 0
      ) {
        continue;
      }

      const blocks = [`*Nero Compta — Rapport du jour*\n\n`];

      if (expiringSoon.length > 0) {
        blocks.push(`*À relancer (sous ${user.alert_days_before} j) : ${expiringSoon.length}*\n`);
        expiringSoon.forEach((sub, idx) => {
          const dateFin = new Date(sub.end_date).toLocaleDateString('fr-FR');
          const cleanPhone = sub.client.whatsapp_number.replace(/\D/g, '');
          const waText = `Bonjour ${sub.client.name}, votre abonnement ${sub.service.name} expire le ${dateFin}. Souhaitez-vous le renouveler ?`;
          const waLink = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(waText)}`;
          blocks.push(
            `${idx + 1}. *${sub.client.name}* — ${sub.service.name} (fin: ${dateFin})\n   [Relancer sur WhatsApp](${waLink})\n`
          );
        });
        blocks.push('\n');
      }

      if (recentlyExpired.length > 0) {
        blocks.push(`*Expirés récemment (< 7 j) : ${recentlyExpired.length}*\n`);
        recentlyExpired.forEach((sub, idx) => {
          const dateFin = new Date(sub.end_date).toLocaleDateString('fr-FR');
          blocks.push(`${idx + 1}. ${sub.client.name} — ${sub.service.name} (expiré le ${dateFin})\n`);
        });
        blocks.push('\n');
      }

      if (unpaidSubs.length > 0) {
        const totalDue = unpaidSubs.reduce(
          (sum, s) => sum + Math.max(0, s.agreed_price - s.amount_paid),
          0
        );
        blocks.push(`*Impayés à recouvrer : ${totalDue.toLocaleString('fr-FR')} ${user.currency}*\n`);
        unpaidSubs.slice(0, 10).forEach((sub, idx) => {
          const reste = Math.max(0, sub.agreed_price - sub.amount_paid);
          blocks.push(
            `${idx + 1}. ${sub.client.name} — ${sub.service.name} : reste *${reste.toLocaleString('fr-FR')} ${user.currency}*\n`
          );
        });
        blocks.push('\n');
      }

      if (accountsToRenew.length > 0) {
        blocks.push(`*Comptes fournisseurs à renouveler (< 7 j) : ${accountsToRenew.length}*\n`);
        accountsToRenew.forEach((acc, idx) => {
          const dateRen = new Date(acc.next_renewal_date).toLocaleDateString('fr-FR');
          blocks.push(
            `${idx + 1}. *${acc.service.name}* (${acc.label || acc.email}) — ${acc.default_cost.toLocaleString('fr-FR')} ${user.currency} le *${dateRen}*\n`
          );
        });
      }

      await sendTelegramChunks(botToken, chatId, blocks);
      summary.push({
        user: user.username,
        expiringSoon: expiringSoon.length,
        recentlyExpired: recentlyExpired.length,
        unpaid: unpaidSubs.length,
        accountsToRenew: accountsToRenew.length,
      });
    }

    res.json({ success: true, sent: summary });
  } catch (error) {
    console.error('[GET /alertes-telegram/daily] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de l'envoi des alertes Telegram." });
  }
});

export default router;