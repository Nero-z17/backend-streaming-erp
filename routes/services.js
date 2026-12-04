// ============================================================================
// backend/routes/services.js
// Rôle : Gérer les services dynamiques (ACCOUNT_BASED comme Netflix/Prime ou
//        DIRECT comme les forfaits Orange) ainsi que leurs grilles tarifaires
//        (ServicePlan), avec Soft Delete (corbeille) et restauration.
// ============================================================================

import express from 'express';
import prisma from '../db.js';
import { logActivity } from '../utils/activityLogger.js';

const router = express.Router();

/**
 * GET /api/services
 * Liste les services de l'utilisateur connecté avec leurs grilles tarifaires actives.
 * Query params optionnels :
 *   - ?includeDeleted=true : inclut les services mis à la corbeille
 *   - ?onlyDeleted=true    : renvoie uniquement le contenu de la corbeille
 */
router.get('/', async (req, res) => {
  try {
    const { includeDeleted, onlyDeleted } = req.query;

    // Construction dynamique du filtre de corbeille
    let deletedFilter = { deleted_at: null };
    if (onlyDeleted === 'true') {
      deletedFilter = { deleted_at: { not: null } };
    } else if (includeDeleted === 'true') {
      deletedFilter = {};
    }

    const services = await prisma.service.findMany({
      where: {
        user_id: req.user.id, // Isolation stricte multi-utilisateur
        ...deletedFilter,
      },
      include: {
        // On n'inclut que les tarifs non supprimés, triés par prix croissant
        plans: {
          where: { deleted_at: null },
          orderBy: { default_price: 'asc' },
        },
        // Compteurs utiles pour l'interface (uniquement les éléments actifs)
        _count: {
          select: {
            accounts: { where: { deleted_at: null } },
            subscriptions: { where: { deleted_at: null, status: 'ACTIVE' } },
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    res.json(services);
  } catch (error) {
    console.error('[GET /services] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la récupération des services." });
  }
});

/**
 * POST /api/services
 * Crée un nouveau service (ex: Disney+, Spotify, Forfait Orange Data...).
 */
router.post('/', async (req, res) => {
  try {
    const { name, type, color, icon_url, default_slots_per_profile, metadata } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Le nom du service est obligatoire." });
    }

    // Vérification que le type envoyé fait bien partie de l'enum Prisma
    const serviceType = type === 'DIRECT' ? 'DIRECT' : 'ACCOUNT_BASED';

    // Anti-doublon : on vérifie qu'aucun service ACTIF ne porte déjà ce nom (insensible à la casse)
    const existing = await prisma.service.findFirst({
      where: {
        user_id: req.user.id,
        deleted_at: null,
        name: { equals: name.trim(), mode: 'insensitive' },
      },
    });

    if (existing) {
      return res.status(409).json({
        error: `Un service actif nommé "${name.trim()}" existe déjà.`,
      });
    }

    const newService = await prisma.service.create({
      data: {
        user_id: req.user.id,
        name: name.trim(),
        type: serviceType,
        color: color || '#2563EB',
        icon_url: icon_url || null,
        // Un service DIRECT n'a pas de profils, donc on force null pour les slots
        default_slots_per_profile:
          serviceType === 'ACCOUNT_BASED' && default_slots_per_profile
            ? parseInt(default_slots_per_profile, 10)
            : null,
        metadata: metadata || undefined,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SERVICE',
      entityId: newService.id,
      action: 'CREATED',
      details: { name: newService.name, type: newService.type },
    });

    res.status(201).json(newService);
  } catch (error) {
    console.error('[POST /services] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la création du service." });
  }
});

/**
 * PUT /api/services/:id
 * Met à jour un service existant appartenant à l'utilisateur connecté.
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, color, icon_url, default_slots_per_profile, metadata } = req.body;

    // Vérification stricte de propriété (anti-IDOR)
    const existing = await prisma.service.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Service introuvable." });
    }

    // Remarque métier : on ne permet pas de changer 'type' (ACCOUNT_BASED <-> DIRECT)
    // après création pour ne pas casser la cohérence des comptes/abonnements existants.
    const updated = await prisma.service.update({
      where: { id },
      data: {
        name: name ? name.trim() : existing.name,
        color: color !== undefined ? color : existing.color,
        icon_url: icon_url !== undefined ? icon_url : existing.icon_url,
        default_slots_per_profile:
          existing.type === 'ACCOUNT_BASED' && default_slots_per_profile !== undefined
            ? default_slots_per_profile
              ? parseInt(default_slots_per_profile, 10)
              : null
            : existing.default_slots_per_profile,
        metadata: metadata !== undefined ? metadata : existing.metadata,
      },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SERVICE',
      entityId: updated.id,
      action: 'UPDATED',
      details: { before: existing.name, after: updated.name },
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /services/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification du service." });
  }
});

/**
 * DELETE /api/services/:id
 * Soft Delete : place le service dans la corbeille sans jamais supprimer
 * l'historique des ventes ou des comptes liés.
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.service.findFirst({
      where: { id, user_id: req.user.id, deleted_at: null },
    });

    if (!existing) {
      return res.status(404).json({ error: "Service introuvable." });
    }

    await prisma.service.update({
      where: { id },
      data: { deleted_at: new Date() },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SERVICE',
      entityId: id,
      action: 'SOFT_DELETED',
      details: { name: existing.name },
    });

    res.json({ message: `Service "${existing.name}" déplacé dans la corbeille.` });
  } catch (error) {
    console.error('[DELETE /services/:id] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la mise en corbeille du service." });
  }
});

/**
 * POST /api/services/:id/restore
 * Restaure un service depuis la corbeille.
 */
router.post('/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.service.findFirst({
      where: { id, user_id: req.user.id, deleted_at: { not: null } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Service introuvable dans la corbeille." });
    }

    const restored = await prisma.service.update({
      where: { id },
      data: { deleted_at: null },
    });

    await logActivity({
      userId: req.user.id,
      entityType: 'SERVICE',
      entityId: id,
      action: 'RESTORED',
      details: { name: restored.name },
    });

    res.json(restored);
  } catch (error) {
    console.error('[POST /services/:id/restore] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la restauration du service." });
  }
});

// ============================================================================
// SOUS-ROUTES : GRILLES TARIFAIRES (ServicePlan)
// ============================================================================

/**
 * POST /api/services/:id/plans
 * Ajoute une formule tarifaire (ex: "1 Mois - 2500 FCFA" ou "7 Jours - 1500 FCFA")
 * à un service existant.
 */
router.post('/:id/plans', async (req, res) => {
  try {
    const { id: serviceId } = req.params;
    const { name, duration_value, duration_unit, default_price, default_cost } = req.body;

    // Vérification que le service parent appartient bien à l'utilisateur connecté
    const service = await prisma.service.findFirst({
      where: { id: serviceId, user_id: req.user.id, deleted_at: null },
    });

    if (!service) {
      return res.status(404).json({ error: "Service parent introuvable." });
    }

    if (!name || !duration_value || default_price === undefined) {
      return res.status(400).json({
        error: "Nom, durée et prix par défaut sont obligatoires.",
      });
    }

    const newPlan = await prisma.servicePlan.create({
      data: {
        service_id: serviceId,
        name: name.trim(),
        duration_value: parseInt(duration_value, 10),
        duration_unit: duration_unit === 'DAYS' ? 'DAYS' : 'MONTHS',
        default_price: parseInt(default_price, 10),
        default_cost: default_cost !== undefined && default_cost !== '' ? parseInt(default_cost, 10) : null,
      },
    });

    res.status(201).json(newPlan);
  } catch (error) {
    console.error('[POST /services/:id/plans] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de l'ajout de la formule tarifaire." });
  }
});

/**
 * PUT /api/services/plans/:planId
 * Modifie une formule tarifaire existante (vérifie la propriété via le service parent).
 */
router.put('/plans/:planId', async (req, res) => {
  try {
    const { planId } = req.params;
    const { name, duration_value, duration_unit, default_price, default_cost, is_active } = req.body;

    // Vérification anti-IDOR en passant par la relation service.user_id
    const existing = await prisma.servicePlan.findFirst({
      where: { id: planId, deleted_at: null, service: { user_id: req.user.id } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Formule tarifaire introuvable." });
    }

    const updated = await prisma.servicePlan.update({
      where: { id: planId },
      data: {
        name: name !== undefined ? name.trim() : existing.name,
        duration_value: duration_value !== undefined ? parseInt(duration_value, 10) : existing.duration_value,
        duration_unit: duration_unit ? (duration_unit === 'DAYS' ? 'DAYS' : 'MONTHS') : existing.duration_unit,
        default_price: default_price !== undefined ? parseInt(default_price, 10) : existing.default_price,
        default_cost:
          default_cost !== undefined
            ? default_cost === '' || default_cost === null
              ? null
              : parseInt(default_cost, 10)
            : existing.default_cost,
        is_active: is_active !== undefined ? Boolean(is_active) : existing.is_active,
      },
    });

    res.json(updated);
  } catch (error) {
    console.error('[PUT /services/plans/:planId] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la modification du tarif." });
  }
});

/**
 * DELETE /api/services/plans/:planId
 * Soft Delete d'une formule tarifaire.
 */
router.delete('/plans/:planId', async (req, res) => {
  try {
    const { planId } = req.params;

    const existing = await prisma.servicePlan.findFirst({
      where: { id: planId, deleted_at: null, service: { user_id: req.user.id } },
    });

    if (!existing) {
      return res.status(404).json({ error: "Formule tarifaire introuvable." });
    }

    await prisma.servicePlan.update({
      where: { id: planId },
      data: { deleted_at: new Date() },
    });

    res.json({ message: "Formule tarifaire déplacée dans la corbeille." });
  } catch (error) {
    console.error('[DELETE /services/plans/:planId] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la suppression du tarif." });
  }
});

export default router;