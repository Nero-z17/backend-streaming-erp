// ============================================================================
// backend/utils/dateUtils.js
// Rôle : Centraliser tous les calculs de dates d'abonnements et de
//        renouvellements fournisseurs en évitant les bugs classiques de JS
//        (ex: 31 janvier + 1 mois qui donnait le 3 mars avec setMonth).
// ============================================================================

/**
 * Ajoute proprement un nombre de mois à une date en plafonnant au dernier jour
 * du mois cible si besoin (ex: 31 janvier + 1 mois -> 28 ou 29 février).
 *
 * @param {Date} baseDate - Date de départ
 * @param {number} monthsToAdd - Nombre de mois à ajouter
 * @returns {Date} Nouvelle date calculée
 */
export function addMonthsSafe(baseDate, monthsToAdd) {
  const date = new Date(baseDate);
  const originalDay = date.getDate();

  // On se place temporairement au 1er du mois pour éviter le débordement JS
  date.setDate(1);
  date.setMonth(date.getMonth() + Number(monthsToAdd));

  // On calcule le dernier jour réel du mois cible (le jour 0 du mois suivant)
  const lastDayOfTargetMonth = new Date(
    date.getFullYear(),
    date.getMonth() + 1,
    0
  ).getDate();

  // On applique le jour d'origine, ou le dernier jour possible du mois cible
  date.setDate(Math.min(originalDay, lastDayOfTargetMonth));
  return date;
}

/**
 * Calcule la date de fin d'un abonnement ou d'un service direct selon
 * duration_value et duration_unit ('DAYS' ou 'MONTHS').
 *
 * @param {Date|string} startDate - Date de début
 * @param {number} durationValue - Nombre de jours ou de mois
 * @param {'DAYS'|'MONTHS'} durationUnit - Unité de durée
 * @returns {Date} Date exacte de fin
 */
export function calculateEndDate(startDate, durationValue, durationUnit = 'MONTHS') {
  const start = new Date(startDate);
  const value = parseInt(durationValue, 10);

  if (durationUnit === 'DAYS') {
    const end = new Date(start);
    end.setDate(end.getDate() + value);
    return end;
  }

  // Par défaut : ajout sécurisé en mois
  return addMonthsSafe(start, value);
}

/**
 * Calcule la prochaine date de renouvellement d'un compte fournisseur
 * à partir de son jour de facturation (billing_day : 1 à 31).
 *
 * @param {number} billingDay - Jour habituel du prélèvement fournisseur (1..31)
 * @param {Date} referenceDate - Date de référence (aujourd'hui par défaut)
 * @returns {Date} Prochaine échéance exacte
 */
export function computeNextRenewalDate(billingDay, referenceDate = new Date()) {
  const today = new Date(referenceDate);
  today.setHours(0, 0, 0, 0);

  // Dernier jour du mois en cours pour éviter un débordement si billingDay = 31 en février
  const lastDayCurrentMonth = new Date(
    today.getFullYear(),
    today.getMonth() + 1,
    0
  ).getDate();

  let candidate = new Date(
    today.getFullYear(),
    today.getMonth(),
    Math.min(billingDay, lastDayCurrentMonth)
  );

  // Si la date de ce mois est déjà passée, on passe proprement au mois suivant
  if (candidate < today) {
    const nextMonthFirst = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const lastDayNextMonth = new Date(
      nextMonthFirst.getFullYear(),
      nextMonthFirst.getMonth() + 1,
      0
    ).getDate();

    candidate = new Date(
      nextMonthFirst.getFullYear(),
      nextMonthFirst.getMonth(),
      Math.min(billingDay, lastDayNextMonth)
    );
  }

  return candidate;
}