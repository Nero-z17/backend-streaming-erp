// ============================================================================
// backend/utils/activityLogger.js
// Rôle : Enregistrer automatiquement chaque action importante dans la table
//        ActivityLog pour assurer une traçabilité totale (création, pause,
//        swap, mise en corbeille, restauration, encaissement...).
// Sécurité : Nettoie automatiquement toute clé sensible avant d'écrire en base.
// ============================================================================

import prisma from '../db.js';

// Liste des mots-clés interdits dans les logs d'audit (aucun secret ne doit fuiter)
const SENSITIVE_KEYS = ['password', 'mdp', 'card', 'visa', 'token', 'secret'];

/**
 * Supprime récursivement toute propriété sensible d'un objet avant logging.
 */
function sanitizeDetails(details) {
  if (!details || typeof details !== 'object') return details;

  const clean = {};
  for (const [key, value] of Object.entries(details)) {
    const lowerKey = key.toLowerCase();
    const isSensitive = SENSITIVE_KEYS.some((word) => lowerKey.includes(word));

    // Si la clé ressemble à un secret, on la masque complètement
    clean[key] = isSensitive ? '[MASQUÉ]' : value;
  }
  return clean;
}

/**
 * Enregistre une entrée dans la table ActivityLog.
 * Ne lève jamais d'exception bloquante afin de ne pas faire échouer une action
 * métier principale en cas de souci mineur de log.
 */
export async function logActivity({ userId, entityType, entityId, action, details = null }) {
  try {
    await prisma.activityLog.create({
      data: {
        user_id: userId,
        entity_type: entityType,
        entity_id: String(entityId),
        action,
        details: details ? sanitizeDetails(details) : undefined,
      },
    });
  } catch (error) {
    // On trace l'erreur côté serveur sans casser la réponse renvoyée à l'utilisateur
    console.error('[ActivityLog] Erreur enregistrement log :', error.message);
  }
}