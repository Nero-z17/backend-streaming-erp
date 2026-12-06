// ============================================================================
// backend/routes/settings.js
// Rôle : Regrouper les fonctionnalités transverses de Nero Compta V2 :
//        1. Profil & configuration Telegram (avec bouton "Tester l'alerte")
//        2. Modèles de messages WhatsApp (CRUD complet)
//        3. Corbeille globale (vue unifiée de tous les éléments Soft Deleted)
//        4. Journal d'audit (ActivityLog)
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import { logActivity } from '../utils/activityLogger.js';

const router = express.Router();

const VALID_TEMPLATE_TYPES = ['DELIVERY', 'REMINDER', 'EXPIRED', 'UNPAID', 'SWAP', 'CUSTOM'];

// ============================================================================
// 1. PRÉFÉRENCES UTILISATEUR & TELEGRAM
// ============================================================================

/**
 * GET /api/settings/profile
 * Renvoie les préférences de l'utilisateur (sans jamais exposer le token Telegram en clair).
 */
router.get('/profile', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        currency: true,
        telegram_chat_id: true,
        telegram_bot_token_encrypted: true,
        alert_days_before: true,
      },
    });

    if (!user) return res.status(404).json({ error: "Utilisateur introuvable." });

    res.json({
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      currency: user.currency,
      telegram_chat_id: user.telegram_chat_id,
      // On indique seulement si un token est configuré, sans jamais le renvoyer au navigateur
      has_telegram_token: Boolean(user.telegram_bot_token_encrypted),
      alert_days_before: user.alert_days_before,
    });
  } catch (error) {
    console.error('[GET /settings/profile] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement des paramètres." });
  }
});

/**
 * PUT /api/settings/profile
 * Met à jour les préférences (devise, délai d'alerte, config Telegram chiffrée).
 */
router.put('/profile', async (req, res) => {
  try {
    const { email, currency, language, telegram_bot_token, telegram_chat_id, alert_days_before } = req.body;

    const existing = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!existing) return res.status(404).json({ error: "Utilisateur introuvable." });

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        email: email !== undefined ? (email ? email.trim() : null) : existing.email,
        currency: currency ? currency.trim() : existing.currency,
        language: language === 'en' ? 'en' : language === 'fr' ? 'fr' : existing.language,
        telegram_chat_id:
          telegram_chat_id !== undefined
            ? telegram_chat_id
              ? telegram_chat_id.trim()
              : null
            : existing.telegram_chat_id,
        // Chiffrement AES-256-GCM du token Telegram uniquement s'il est modifié
        telegram_bot_token_encrypted:
          telegram_bot_token !== undefined && telegram_bot_token !== ''
            ? encrypt(telegram_bot_token.trim())
            : existing.telegram_bot_token_encrypted,
        alert_days_before:
          alert_days_before !== undefined
            ? Math.max(1, Math.min(30, parseInt(alert_days_before, 10)))
            : existing.alert_days_before,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'USER',
      entityId: req.user.id,
      action: 'SETTINGS_UPDATED',
      details: { currency: updated.currency, alert_days_before: updated.alert_days_before },
    });

    res.json({
      message: "Paramètres mis à jour.",
      currency: updated.currency,
      alert_days_before: updated.alert_days_before,
      telegram_chat_id: updated.telegram_chat_id,
      has_telegram_token: Boolean(updated.telegram_bot_token_encrypted),
    });
  } catch (error) {
    console.error('[PUT /settings/profile] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la mise à jour des paramètres." });
  }
});

/**
 * POST /api/settings/telegram/test
 * Envoie un message de test immédiat sur le bot Telegram configuré.
 */
router.post('/telegram/test', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });

    const botToken = user?.telegram_bot_token_encrypted
      ? decrypt(user.telegram_bot_token_encrypted)
      : process.env.TELEGRAM_BOT_TOKEN;
    const chatId = user?.telegram_chat_id || process.env.TELEGRAM_CHAT_ID;

    if (!botToken || !chatId) {
      return res.status(400).json({
        error: "Configurez d'abord votre Token Bot Telegram et votre Chat ID.",
      });
    }

    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `Test réussi depuis *Nero Compta V2* !\nVos alertes automatiques sont bien connectées.`,
        parse_mode: 'Markdown',
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(400).json({
        error: `Telegram a refusé l'envoi : ${data.description || 'Erreur inconnue'}`,
      });
    }

    res.json({ success: true, message: "Message de test envoyé sur Telegram !" });
  } catch (error) {
    console.error('[POST /settings/telegram/test] Erreur :', error);
    res.status(500).json({ error: "Impossible de contacter l'API Telegram." });
  }
});


/**
 * POST /api/settings/telegram/send-now
 * Envoie immédiatement sur Telegram le vrai bilan opérationnel du jour
 * (abonnements à relancer, impayés en cours, comptes fournisseurs à renouveler).
 */
router.post('/telegram/send-now', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const botToken = user?.telegram_bot_token_encrypted
      ? decrypt(user.telegram_bot_token_encrypted)
      : process.env.TELEGRAM_BOT_TOKEN;
    const chatId = user?.telegram_chat_id || process.env.TELEGRAM_CHAT_ID;

    if (!botToken || !chatId) {
      return res.status(400).json({
        error: "Configurez d'abord votre Token Bot Telegram et votre Chat ID.",
      });
    }

    const isEn = user?.language === 'en';
    const locale = isEn ? 'en-US' : 'fr-FR';
    const currency = user?.currency || 'FCFA';
    const daysWindow = user?.alert_days_before || 3;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const limitDate = new Date(today);
    limitDate.setDate(limitDate.getDate() + daysWindow);
    limitDate.setHours(23, 59, 59, 999);

    const in7Days = new Date(today);
    in7Days.setDate(in7Days.getDate() + 7);
    in7Days.setHours(23, 59, 59, 999);

    // Récupération des urgences exactes de l'utilisateur
    const [expiringSubs, unpaidSubs, accountsToRenew] = await Promise.all([
      prisma.subscription.findMany({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          status: 'ACTIVE',
          end_date: { gte: today, lte: limitDate },
        },
        include: { client: true, service: true },
        orderBy: { end_date: 'asc' },
      }),
      prisma.subscription.findMany({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          payment_status: { in: ['PENDING', 'PARTIAL'] },
        },
        include: { client: true, service: true },
      }),
      prisma.account.findMany({
        where: {
          user_id: req.user.id,
          deleted_at: null,
          status: 'ACTIVE',
          next_renewal_date: { lte: in7Days },
        },
        include: { service: true },
        orderBy: { next_renewal_date: 'asc' },
      }),
    ]);

    const unpaidTotal = unpaidSubs.reduce(
      (sum, s) => sum + Math.max(0, s.agreed_price - s.amount_paid),
      0
    );

    // Construction du message propre (sans surcharge)
    const lines = [
      isEn
        ? `Nero Compta — Daily Alert (${new Date().toLocaleDateString(locale)})`
        : `Nero Compta — Bilan du jour (${new Date().toLocaleDateString(locale)})`,
      '',
      isEn
        ? `Expiring soon (${daysWindow}d): ${expiringSubs.length}`
        : `Expirations proches (${daysWindow} j) : ${expiringSubs.length}`,
      ...expiringSubs.slice(0, 10).map(
        (s) =>
          `- ${s.client.name} (${s.service.name}) -> ${new Date(s.end_date).toLocaleDateString(locale)}`
      ),
      '',
      isEn
        ? `Unpaid balances: ${unpaidSubs.length} (${unpaidTotal.toLocaleString(locale)} ${currency})`
        : `Impayes a encaisser : ${unpaidSubs.length} (${unpaidTotal.toLocaleString(locale)} ${currency})`,
      ...unpaidSubs.slice(0, 10).map((s) => {
        const due = Math.max(0, s.agreed_price - s.amount_paid);
        return `- ${s.client.name} (${s.service.name}) : ${due.toLocaleString(locale)} ${currency}`;
      }),
      '',
      isEn
        ? `Provider accounts to renew (7d): ${accountsToRenew.length}`
        : `Comptes fournisseurs a renouveler (7 j) : ${accountsToRenew.length}`,
      ...accountsToRenew.slice(0, 10).map(
        (a) =>
          `- ${a.label || a.email} (${a.service?.name || ''}) -> ${new Date(a.next_renewal_date).toLocaleDateString(locale)}`
      ),
    ];

    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
      }),
    });

    if (!tgRes.ok) {
      const errBody = await tgRes.text();
      return res.status(400).json({ error: `Erreur Telegram : ${errBody}` });
    }

    res.json({
      message: isEn ? 'Daily Telegram report sent!' : 'Bilan du jour envoyé sur Telegram !',
    });
  } catch (error) {
    console.error('[POST /settings/telegram/send-now] Erreur :', error);
    res.status(500).json({ error: "Impossible d'envoyer le bilan Telegram." });
  }
});

// ============================================================================
// 2. MODÈLES DE MESSAGES WHATSAPP (MessageTemplate)
// ============================================================================

router.get('/templates', async (req, res) => {
  try {
    const templates = await prisma.messageTemplate.findMany({
      where: { user_id: req.user.id },
      orderBy: [{ type: 'asc' }, { is_default: 'desc' }],
    });
    res.json(templates);
  } catch (error) {
    console.error('[GET /settings/templates] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement des modèles WhatsApp." });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const { type, name, content, is_default = false } = req.body;

    if (!name || !content) {
      return res.status(400).json({ error: "Le nom et le contenu du modèle sont obligatoires." });
    }

    const finalType = VALID_TEMPLATE_TYPES.includes(type) ? type : 'CUSTOM';

    const created = await prisma.$transaction(async (tx) => {
      // Si ce modèle devient le modèle par défaut de son type, on désactive les autres
      if (is_default) {
        await tx.messageTemplate.updateMany({
          where: { user_id: req.user.id, type: finalType },
          data: { is_default: false },
        });
      }

      return tx.messageTemplate.create({
        data: {
          user_id: req.user.id,
          type: finalType,
          name: name.trim(),
          content,
          is_default: Boolean(is_default),
        },
      });
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('[POST /settings/templates] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création du modèle." });
  }
});

router.put('/templates/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, content, is_default } = req.body;

    const existing = await prisma.messageTemplate.findFirst({
      where: { id, user_id: req.user.id },
    });

    if (!existing) return res.status(404).json({ error: "Modèle introuvable." });

    const updated = await prisma.$transaction(async (tx) => {
      if (is_default) {
        await tx.messageTemplate.updateMany({
          where: { user_id: req.user.id, type: existing.type, id: { not: id } },
          data: { is_default: false },
        });
      }

      return tx.messageTemplate.update({
        where: { id },
        data: {
          name: name !== undefined ? name.trim() : existing.name,
          content: content !== undefined ? content : existing.content,
          is_default: is_default !== undefined ? Boolean(is_default) : existing.is_default,
        },
      });
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /settings/templates/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification du modèle." });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.messageTemplate.findFirst({
      where: { id, user_id: req.user.id },
    });
    if (!existing) return res.status(404).json({ error: "Modèle introuvable." });

    await prisma.messageTemplate.delete({ where: { id } });
    res.json({ message: "Modèle supprimé." });
  } catch (error) {
    console.error('[DELETE /settings/templates/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la suppression du modèle." });
  }
});

// ============================================================================
// 3. CORBEILLE GLOBALE & JOURNAL D'AUDIT (ActivityLog)
// ============================================================================

/**
 * GET /api/settings/trash
 * Regroupe en un seul appel tout ce qui est actuellement dans la corbeille
 * (services, comptes, clients, abonnements, dépenses) pour permettre la restauration.
 */
router.get('/trash', async (req, res) => {
  try {
    const userId = req.user.id;

    const [services, accounts, clients, subscriptions, expenses] = await Promise.all([
      prisma.service.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.account.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        select: {
          id: true,
          label: true,
          email: true,
          deleted_at: true,
          service: { select: { name: true } },
        },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.client.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.subscription.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        include: {
          client: { select: { name: true } },
          service: { select: { name: true } },
        },
        orderBy: { deleted_at: 'desc' },
      }),
      prisma.expense.findMany({
        where: { user_id: userId, deleted_at: { not: null } },
        orderBy: { deleted_at: 'desc' },
      }),
    ]);

    res.json({ services, accounts, clients, subscriptions, expenses });
  } catch (error) {
    console.error('[GET /settings/trash] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement de la corbeille." });
  }
});

/**
 * GET /api/settings/activity
 * Renvoie les 50 dernières actions tracées dans ActivityLog.
 */
router.get('/activity', async (req, res) => {
  try {
    const limit = Math.min(200, parseInt(req.query.limit || 50, 10));

    const logs = await prisma.activityLog.findMany({
      where: { user_id: req.user.id },
      orderBy: { created_at: 'desc' },
      take: limit,
    });

    res.json(logs);
  } catch (error) {
    console.error('[GET /settings/activity] Erreur :', error);
    res.status(500).json({ error: "Erreur lors du chargement du journal d'activité." });
  }
});

export default router;