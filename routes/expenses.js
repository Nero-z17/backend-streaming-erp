// ============================================================================
// backend/routes/expenses.js
// Rôle : Gérer les dépenses annexes (Pub Facebook, Frais Mobile Money,
//        Internet, Graphisme, Autre) avec filtres, corbeille et restauration.
// Règle comptable : Les achats/renouvellements de comptes fournisseurs ne
//                   vont JAMAIS ici (ils sont dans AccountPayment).
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { logActivity } from '../utils/activityLogger.js';

const router = express.Router();

const VALID_CATEGORIES = [
  'FACEBOOK_ADS',
  'MOBILE_MONEY_FEES',
  'INTERNET',
  'GRAPHIC_DESIGN',
  'OTHER',
];

/**
 * GET /api/expenses
 * Liste les dépenses de l'utilisateur avec filtres optionnels :
 *   - ?category=FACEBOOK_ADS
 *   - ?month=12&year=2026
 *   - ?onlyDeleted=true
 */
router.get('/', async (req, res) => {
  try {
    const { category, month, year, onlyDeleted } = req.query;

    const where = {
      user_id: req.user.id,
      deleted_at: onlyDeleted === 'true' ? { not: null } : null,
      ...(category && VALID_CATEGORIES.includes(category) ? { category } : {}),
    };

    // Filtre mensuel optionnel si month + year sont fournis
    if (month && year) {
      const m = parseInt(month, 10);
      const y = parseInt(year, 10);
      where.date = {
        gte: new Date(y, m - 1, 1),
        lt: new Date(y, m, 1),
      };
    }

    const expenses = await prisma.expense.findMany({
      where,
      orderBy: { date: 'desc' },
    });

    res.json(expenses);
  } catch (error) {
    console.error('[GET /expenses] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération des dépenses." });
  }
});

/**
 * POST /api/expenses
 * Ajoute une nouvelle dépense annexe.
 */
router.post('/', async (req, res) => {
  try {
    const { date, category, amount, description } = req.body;

    const parsedAmount = parseInt(amount, 10);
    if (!parsedAmount || parsedAmount <= 0) {
      return res.status(400).json({ error: "Le montant doit être supérieur à 0 FCFA." });
    }

    const finalCategory = VALID_CATEGORIES.includes(category) ? category : 'OTHER';

    const newExpense = await prisma.expense.create({
      data: {
        user_id: req.user.id,
        date: date ? new Date(date) : new Date(),
        category: finalCategory,
        amount: parsedAmount,
        description: description ? description.trim() : null,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'EXPENSE',
      entityId: newExpense.id,
      action: 'CREATED',
      details: { category: finalCategory, amount: parsedAmount },
    });

    res.status(201).json(newExpense);
  } catch (error) {
    console.error('[POST /expenses] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de l'ajout de la dépense." });
  }
});

/**
 * PUT /api/expenses/:id
 * Met à jour une dépense existante (vérification anti-IDOR).
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { date, category, amount, description } = req.body;

    const existing = await prisma.expense.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Dépense introuvable." });
    }

    const updated = await prisma.expense.update({
      where: { id },
      data: {
        date: date ? new Date(date) : existing.date,
        category: category && VALID_CATEGORIES.includes(category) ? category : existing.category,
        amount: amount !== undefined ? parseInt(amount, 10) : existing.amount,
        description: description !== undefined ? (description ? description.trim() : null) : existing.description,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'EXPENSE',
      entityId: id,
      action: 'UPDATED',
      details: { category: updated.category, amount: updated.amount },
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /expenses/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification de la dépense." });
  }
});

/**
 * DELETE /api/expenses/:id
 * Soft Delete (corbeille).
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.expense.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Dépense introuvable." });
    }

    await prisma.expense.update({
      where: { id },
      data: { deleted_at: new Date() },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'EXPENSE',
      entityId: id,
      action: 'SOFT_DELETED',
      details: { amount: existing.amount, category: existing.category },
    });

    res.json({ message: "Dépense déplacée dans la corbeille." });
  } catch (error) {
    console.error('[DELETE /expenses/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la suppression de la dépense." });
  }
});

/**
 * POST /api/expenses/:id/restore
 * Restaure une dépense depuis la corbeille.
 */
router.post('/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.expense.findFirst({
      where: { id, user_id: req.user.id, deleted_at: { not: null } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Dépense introuvable dans la corbeille." });
    }

    const restored = await prisma.expense.update({
      where: { id },
      data: { deleted_at: null },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'EXPENSE',
      entityId: id,
      action: 'RESTORED',
    });

    res.json(restored);
  } catch (error) {
    console.error('[POST /expenses/:id/restore] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la restauration de la dépense." });
  }
});

export default router;