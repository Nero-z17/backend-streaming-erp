// ============================================================================
// backend/scripts/importV1Backup.js
// Rôle : Importer une sauvegarde JSON Nero ERP V1 dans Nero Compta V2
//        de manière idempotente, chiffrée (AES-256-GCM) et réutilisable
//        en test comme en production.
//
// Usage (depuis backend/) :
//   1. Simulation sans écriture :
//      node scripts/importV1Backup.js ../Backup_Nero_ERP_Admin_2026-12-03.json --dry-run
//
//   2. Import réel (si le compte ryano / ryanowafeu5@gmail.com existe déjà) :
//      node scripts/importV1Backup.js ../Backup_Nero_ERP_Admin_2026-12-03.json
//
//   3. Import réel si le compte n'existe pas encore en base :
//      IMPORT_USER_PASSWORD="TonMotDePasseFort!" node scripts/importV1Backup.js ../Backup_Nero_ERP_Admin_2026-12-03.json
//
// Options :
//   --dry-run                     Vérifie et affiche le plan sans rien écrire
//   --payment-method=OTHER        MTN_MOMO | ORANGE_MONEY | CASH | CARD | OTHER (défaut: OTHER)
//   --email=ryanowafeu5@gmail.com Email cible (défaut: ryanowafeu5@gmail.com)
//   --username=ryano              Nom d'utilisateur cible (défaut: ryano)
// ============================================================================

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import prisma from '../db.js';
import { encrypt } from '../utils/crypto.js';

// ----------------------------------------------------------------------------
// CONFIGURATION & MAPPINGS V1 -> V2
// ----------------------------------------------------------------------------

const PLATFORM_MAP = {
  NETFLIX: { name: 'Netflix', color: '#E50914', default_slots_per_profile: 2 },
  PRIME: { name: 'Prime Video', color: '#00A8E1', default_slots_per_profile: 2 },
  CRUNCHYROLL: { name: 'Crunchyroll', color: '#F47521', default_slots_per_profile: 2 },
};

const VALID_ACCOUNT_STATUSES = new Set(['ACTIVE', 'PAUSED', 'EXPIRED']);
const VALID_SUB_STATUSES = new Set(['ACTIVE', 'EXPIRED', 'SUSPENDED', 'CANCELLED']);
const VALID_PAYMENT_METHODS = new Set(['MTN_MOMO', 'ORANGE_MONEY', 'CASH', 'CARD', 'OTHER']);
const VALID_EXPENSE_CATEGORIES = new Set([
  'FACEBOOK_ADS',
  'MOBILE_MONEY_FEES',
  'INTERNET',
  'GRAPHIC_DESIGN',
  'OTHER',
]);

const DEFAULT_TEMPLATES = [
  {
    type: 'DELIVERY',
    name: 'Livraison accès standard',
    is_default: true,
    content:
      "Bonjour {client},\n\nVoici vos accès {service} :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nCode PIN : {pin}\nValide jusqu'au : {end_date}\n\nMerci de respecter uniquement votre écran attribué.",
  },
  {
    type: 'REMINDER',
    name: 'Relance avant expiration',
    is_default: true,
    content:
      "Bonjour {client},\n\nVotre abonnement {service} arrive à expiration le {end_date}. Souhaitez-vous le renouveler afin d'éviter toute coupure ?",
  },
  {
    type: 'EXPIRED',
    name: 'Abonnement expiré',
    is_default: true,
    content:
      'Bonjour {client},\n\nVotre accès {service} a expiré le {end_date}. Faites-nous signe dès que vous souhaitez le réactiver.',
  },
  {
    type: 'UNPAID',
    name: 'Rappel de solde restant',
    is_default: true,
    content:
      "Bonjour {client},\n\nSauf erreur de notre part, il reste un solde de {remaining} FCFA à régler pour votre abonnement {service}. Merci d'avance.",
  },
  {
    type: 'SWAP',
    name: 'Changement de compte (Migration)',
    is_default: true,
    content:
      'Bonjour {client},\n\nSuite à une maintenance, nous avons migré votre accès {service} sur un nouveau compte :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}\nVotre date de fin ({end_date}) reste inchangée.',
  },
];

// ----------------------------------------------------------------------------
// HELPERS
// ----------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.slice(2);
  let filePath = null;
  let dryRun = false;
  let paymentMethod = 'OTHER';
  let targetEmail = 'ryanowafeu5@gmail.com';
  let targetUsername = 'ryano';

  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--payment-method=')) {
      paymentMethod = arg.split('=')[1].trim().toUpperCase();
    } else if (arg.startsWith('--email=')) {
      targetEmail = arg.split('=')[1].trim().toLowerCase();
    } else if (arg.startsWith('--username=')) {
      targetUsername = arg.split('=')[1].trim();
    } else if (!arg.startsWith('--') && !filePath) {
      filePath = arg;
    }
  }

  if (!filePath) {
    throw new Error(
      'Chemin du fichier JSON manquant.\nUsage : node scripts/importV1Backup.js <chemin/backup.json> [--dry-run]'
    );
  }
  if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
    throw new Error(
      `--payment-method invalide : "${paymentMethod}". Valeurs autorisées : ${[...VALID_PAYMENT_METHODS].join(', ')}`
    );
  }

  return { filePath: path.resolve(filePath), dryRun, paymentMethod, targetEmail, targetUsername };
}

/**
 * Génère un UUID déterministe (RFC 4122) à partir d'une clé stable.
 * Garantit l'idempotence des Payment et AccountPayment dérivés de la V1.
 */
function deterministicUuid(seedKey) {
  const hash = crypto.createHash('sha256').update(seedKey).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

function addMonthsUTC(date, months) {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCMonth(result.getUTCMonth() + months);
  if (result.getUTCDate() < day) {
    result.setUTCDate(0);
  }
  return result;
}

function computeNextRenewalDate(startDate, referenceDate) {
  let candidate = new Date(startDate.getTime());
  let guard = 0;
  while (candidate < referenceDate && guard < 120) {
    candidate = addMonthsUTC(candidate, 1);
    guard += 1;
  }
  return candidate;
}

function parseDateSafe(value, fieldName) {
  const parsed = new Date(value);
  if (!value || Number.isNaN(parsed.getTime())) {
    throw new Error(`Date invalide pour ${fieldName} : ${value}`);
  }
  return parsed;
}

async function runInChunks(items, chunkSize, handler) {
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    await Promise.all(chunk.map(handler));
  }
}

function getPlatformConfig(platformRaw) {
  const key = String(platformRaw || 'OTHER').trim().toUpperCase();
  if (PLATFORM_MAP[key]) return PLATFORM_MAP[key];
  const fallbackName = key.charAt(0) + key.slice(1).toLowerCase();
  return { name: fallbackName, color: '#6366F1', default_slots_per_profile: 2 };
}

// ----------------------------------------------------------------------------
// VÉRIFICATION DES CONFLITS DE PROPRIÉTÉ (ANTI-ÉCRASEMENT MULTI-TENANT)
// ----------------------------------------------------------------------------

async function assertNoOwnershipConflicts(userId, backup) {
  const checks = [
    {
      label: 'Client',
      ids: backup.clients.map((c) => c.id_clt),
      query: (ids) =>
        prisma.client.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
    {
      label: 'Account',
      ids: backup.accounts.map((a) => a.id_acct),
      query: (ids) =>
        prisma.account.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
    {
      label: 'Subscription',
      ids: backup.subscriptions.map((s) => s.id_subs),
      query: (ids) =>
        prisma.subscription.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
    {
      label: 'Expense',
      ids: backup.expenses.map((e) => e.id_exp),
      query: (ids) =>
        prisma.expense.findMany({
          where: { id: { in: ids }, user_id: { not: userId } },
          select: { id: true },
        }),
    },
  ];

  for (const check of checks) {
    if (!check.ids.length) continue;
    const conflicts = await check.query(check.ids);
    if (conflicts.length > 0) {
      throw new Error(
        `Conflit détecté : ${conflicts.length} enregistrement(s) ${check.label} de ce backup appartiennent déjà à un autre utilisateur. Import annulé.`
      );
    }
  }
}

// ----------------------------------------------------------------------------
// RÉSOLUTION DU COMPTE UTILISATEUR CIBLE
// ----------------------------------------------------------------------------

async function resolveTargetUser({ targetEmail, targetUsername, dryRun }) {
  const [byEmail, byUsername] = await Promise.all([
    prisma.user.findUnique({ where: { email: targetEmail } }),
    prisma.user.findUnique({ where: { username: targetUsername } }),
  ]);

  if (byEmail && byUsername && byEmail.id !== byUsername.id) {
    throw new Error(
      `Conflit de comptes : "${targetEmail}" et "${targetUsername}" correspondent à deux utilisateurs différents en base.`
    );
  }

  let user = byEmail || byUsername;

  if (user) {
    console.log(`Compte cible trouvé : id=${user.id} (username=${user.username}, email=${user.email})`);
    if (!dryRun) {
      const updates = {};
      if (!user.username) updates.username = targetUsername;
      if (!user.email) updates.email = targetEmail;
      if (!user.email_verified) updates.email_verified = true;
      if (!user.onboarding_completed) updates.onboarding_completed = true;

      if (Object.keys(updates).length > 0) {
        user = await prisma.user.update({ where: { id: user.id }, data: updates });
        console.log('Compte existant complété (sans toucher au mot de passe ni à Google OAuth).');
      }
    }
    return user;
  }

  if (dryRun) {
    console.log(
      `[DRY-RUN] Aucun compte existant pour ${targetUsername} / ${targetEmail}. ` +
        `En exécution réelle, crée d'abord le compte dans l'app ou fournis IMPORT_USER_PASSWORD.`
    );
    return null;
  }

  const rawPassword = process.env.IMPORT_USER_PASSWORD;
  if (!rawPassword || rawPassword.length < 8) {
    throw new Error(
      `Le compte "${targetUsername}" (${targetEmail}) n'existe pas encore en base.\n` +
        `Option A (recommandée) : inscris-toi d'abord sur l'app avec ${targetEmail} / ${targetUsername}, puis relance ce script.\n` +
        `Option B : relance avec IMPORT_USER_PASSWORD="UnMotDePasseFort(8+car)" pour créer le compte automatiquement.`
    );
  }

  const passwordHash = await bcrypt.hash(rawPassword, 10);
  user = await prisma.user.create({
    data: {
      username: targetUsername,
      email: targetEmail,
      password_hash: passwordHash,
      role: 'OWNER',
      language: 'fr',
      currency: 'FCFA',
      email_verified: true,
      onboarding_completed: true,
      alert_days_before: 3,
    },
  });
  console.log(`Compte OWNER créé : username="${user.username}", email="${user.email}".`);
  return user;
}

// ----------------------------------------------------------------------------
// EXÉCUTION PRINCIPALE
// ----------------------------------------------------------------------------

async function main() {
  const { filePath, dryRun, paymentMethod, targetEmail, targetUsername } = parseArgs(process.argv);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Fichier introuvable : ${filePath}`);
  }

  // Vérification immédiate de la clé de chiffrement avant toute opération
  encrypt('healthcheck');

  const raw = fs.readFileSync(filePath, 'utf-8');
  const backup = JSON.parse(raw);

  for (const key of ['clients', 'accounts', 'expenses', 'subscriptions']) {
    if (!Array.isArray(backup[key])) {
      throw new Error(`Structure JSON invalide : tableau "${key}" manquant.`);
    }
  }

  // Indexation en mémoire pour valider l'intégrité référentielle avant d'écrire
  const clientIds = new Set(backup.clients.map((c) => c.id_clt));
  const profileToPlatform = new Map();
  let totalProfiles = 0;

  for (const acct of backup.accounts) {
    if (!acct.password_acct) {
      throw new Error(`Compte ${acct.id_acct} sans password_acct (champ obligatoire en V2).`);
    }
    const profiles = Array.isArray(acct.Profiles) ? acct.Profiles : [];
    totalProfiles += profiles.length;
    for (const prof of profiles) {
      profileToPlatform.set(prof.id_profil, acct.platform_acct);
    }
  }

  // Statistiques de contrôle
  const now = new Date();
  const startOfTodayUTC = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  let activeSubsCount = 0;
  let expiredSubsCount = 0;
  let totalCashCollected = 0;
  let overpaidSubs = 0;

  for (const sub of backup.subscriptions) {
    if (!clientIds.has(sub.id_clt)) {
      throw new Error(`Abonnement ${sub.id_subs} référence un client inconnu : ${sub.id_clt}`);
    }
    if (!profileToPlatform.has(sub.id_profil)) {
      throw new Error(`Abonnement ${sub.id_subs} référence un profil inconnu : ${sub.id_profil}`);
    }
    const endDate = parseDateSafe(sub.end_date_subs, `end_date_subs (${sub.id_subs})`);
    const agreed = Math.round(Number(sub.agreed_price_subs) || 0);
    const paid = Math.round(Number(sub.amount_paid_subs) || 0);
    totalCashCollected += paid;
    if (paid > agreed) overpaidSubs += 1;

    if (sub.status_subs === 'ACTIVE' && endDate < startOfTodayUTC) {
      expiredSubsCount += 1;
    } else if (sub.status_subs === 'ACTIVE') {
      activeSubsCount += 1;
    }
  }

  const totalAccountInitialCost = backup.accounts.reduce(
    (sum, a) => sum + Math.round(Number(a.purchase_price_acct) || 0),
    0
  );
  const totalExpenses = backup.expenses.reduce(
    (sum, e) => sum + Math.round(Number(e.amount_exp) || 0),
    0
  );

  console.log('\n=== RÉSUMÉ DE LA SAUVEGARDE V1 ===');
  console.log(`Mode                  : ${dryRun ? 'DRY-RUN (aucune écriture)' : 'IMPORT RÉEL'}`);
  console.log(`Compte cible          : ${targetUsername} <${targetEmail}>`);
  console.log(`Clients               : ${backup.clients.length}`);
  console.log(`Comptes fournisseurs  : ${backup.accounts.length} (coût initial : ${totalAccountInitialCost} FCFA)`);
  console.log(`Profils / Écrans      : ${totalProfiles}`);
  console.log(`Abonnements           : ${backup.subscriptions.length} (${activeSubsCount} actifs, ${expiredSubsCount} reclassés EXPIRED)`);
  console.log(`Paiements clients     : ${totalCashCollected} FCFA (méthode par défaut : ${paymentMethod})`);
  console.log(`Dépenses annexes      : ${backup.expenses.length} (${totalExpenses} FCFA)`);
  if (overpaidSubs > 0) {
    console.log(`Note                  : ${overpaidSubs} abonnement(s) avec montant payé > prix convenu (conservé tel quel).`);
  }
  console.log('==================================\n');

  const user = await resolveTargetUser({ targetEmail, targetUsername, dryRun });

  if (dryRun) {
    if (user) {
      await assertNoOwnershipConflicts(user.id, backup);
      console.log('[DRY-RUN] Aucun conflit de propriété détecté. Prêt pour import réel.');
    }
    return;
  }

  await assertNoOwnershipConflicts(user.id, backup);

  // 1. Modèles WhatsApp par défaut (uniquement si le compte n'en a pas encore)
  const existingTemplatesCount = await prisma.messageTemplate.count({
    where: { user_id: user.id },
  });
  if (existingTemplatesCount === 0) {
    await prisma.messageTemplate.createMany({
      data: DEFAULT_TEMPLATES.map((tpl) => ({ ...tpl, user_id: user.id })),
    });
    console.log(`+ ${DEFAULT_TEMPLATES.length} modèles WhatsApp par défaut créés.`);
  }

  // 2. Services (Netflix, Prime Video, Crunchyroll...)
  const uniquePlatforms = [...new Set(backup.accounts.map((a) => String(a.platform_acct || 'OTHER').toUpperCase()))];
  const serviceByPlatform = new Map();

  for (const platformKey of uniquePlatforms) {
    const cfg = getPlatformConfig(platformKey);
    let service = await prisma.service.findFirst({
      where: {
        user_id: user.id,
        deleted_at: null,
        name: { equals: cfg.name, mode: 'insensitive' },
      },
    });
    if (!service) {
      service = await prisma.service.create({
        data: {
          user_id: user.id,
          name: cfg.name,
          type: 'ACCOUNT_BASED',
          color: cfg.color,
          default_slots_per_profile: cfg.default_slots_per_profile,
        },
      });
    }
    serviceByPlatform.set(platformKey, service);
  }
  console.log(`+ ${serviceByPlatform.size} service(s) prêts : ${[...serviceByPlatform.values()].map((s) => s.name).join(', ')}.`);

  // 3. Clients (par lots de 20)
  await runInChunks(backup.clients, 20, (clt) => {
    const createdAt = clt.created_date_clt ? parseDateSafe(clt.created_date_clt, 'created_date_clt') : new Date();
    const data = {
      user_id: user.id,
      name: String(clt.name_clt || 'Client sans nom').trim(),
      whatsapp_number: String(clt.whatsapp_number_clt || '').trim(),
      note: clt.note_clt ? String(clt.note_clt).trim() : null,
      deleted_at: null,
    };
    return prisma.client.upsert({
      where: { id: clt.id_clt },
      update: data,
      create: { id: clt.id_clt, ...data, created_at: createdAt },
    });
  });
  console.log(`+ ${backup.clients.length} clients importés/mis à jour.`);

  // 4. Comptes fournisseurs + Profils + Paiement initial fournisseur (AccountPayment)
  const platformCounters = {};
  const profileToServiceId = new Map();

  for (const acct of backup.accounts) {
    const platformKey = String(acct.platform_acct || 'OTHER').toUpperCase();
    const service = serviceByPlatform.get(platformKey);
    platformCounters[platformKey] = (platformCounters[platformKey] || 0) + 1;

    const startDate = parseDateSafe(acct.start_date_acct, `start_date_acct (${acct.id_acct})`);
    const defaultCost = Math.round(Number(acct.purchase_price_acct) || 0);
    const status = VALID_ACCOUNT_STATUSES.has(acct.status_acct) ? acct.status_acct : 'ACTIVE';
    const cardLabel = acct.visa_acct ? `Visa **** ${String(acct.visa_acct).trim()}` : null;
    const label = `${service.name} #${platformCounters[platformKey]}`;

    const accountData = {
      user_id: user.id,
      service_id: service.id,
      label,
      email: String(acct.email_acct || '').trim(),
      password_encrypted: encrypt(acct.password_acct),
      gmail_password_encrypted: encrypt(acct.mdp_gmail_acct),
      card_info_encrypted: encrypt(cardLabel),
      default_cost: defaultCost,
      billing_day: startDate.getUTCDate(),
      next_renewal_date: computeNextRenewalDate(startDate, startOfTodayUTC),
      status,
      deleted_at: null,
    };

    await prisma.account.upsert({
      where: { id: acct.id_acct },
      update: accountData,
      create: { id: acct.id_acct, ...accountData, created_at: startDate },
    });

    // Paiement initial du compte (pour que les coûts fournisseurs V2 reflètent au moins l'achat initial)
    if (defaultCost > 0) {
      const accountPaymentId = deterministicUuid(`v1_account_initial_payment:${acct.id_acct}`);
      const apData = {
        user_id: user.id,
        account_id: acct.id_acct,
        amount: defaultCost,
        paid_at: startDate,
        period_start: startDate,
        period_end: addMonthsUTC(startDate, 1),
        payment_method: cardLabel || 'Import V1',
        note: 'Achat initial importé depuis sauvegarde V1',
        deleted_at: null,
      };
      await prisma.accountPayment.upsert({
        where: { id: accountPaymentId },
        update: apData,
        create: { id: accountPaymentId, ...apData, created_at: startDate },
      });
    }

    // Profils rattachés
    const profiles = Array.isArray(acct.Profiles) ? acct.Profiles : [];
    await runInChunks(profiles, 20, (prof) => {
      profileToServiceId.set(prof.id_profil, service.id);
      const profData = {
        account_id: acct.id_acct,
        name: String(prof.name_profil || 'Profil').trim(),
        pin_code: prof.pin_code_profil ? String(prof.pin_code_profil).trim() : null,
        max_slots: service.default_slots_per_profile || 2,
        deleted_at: null,
      };
      return prisma.profile.upsert({
        where: { id: prof.id_profil },
        update: profData,
        create: { id: prof.id_profil, ...profData, created_at: startDate },
      });
    });
  }
  console.log(`+ ${backup.accounts.length} comptes, ${totalProfiles} profils et paiements initiaux importés.`);

  // 5. Abonnements + Paiements clients (Payment) par lots de 20
  await runInChunks(backup.subscriptions, 20, async (sub) => {
    const startDate = parseDateSafe(sub.start_date_subs, `start_date_subs (${sub.id_subs})`);
    const endDate = parseDateSafe(sub.end_date_subs, `end_date_subs (${sub.id_subs})`);
    const serviceId = profileToServiceId.get(sub.id_profil);
    const durationValue = Math.max(1, parseInt(sub.duration_months_subs, 10) || 1);
    const agreedPrice = Math.round(Number(sub.agreed_price_subs) || 0);
    const amountPaid = Math.round(Number(sub.amount_paid_subs) || 0);

    let status = VALID_SUB_STATUSES.has(sub.status_subs) ? sub.status_subs : 'ACTIVE';
    if (status === 'ACTIVE' && endDate < startOfTodayUTC) {
      status = 'EXPIRED';
    }

    let paymentStatus = 'PENDING';
    if (amountPaid >= agreedPrice && agreedPrice > 0) {
      paymentStatus = 'PAID';
    } else if (amountPaid > 0) {
      paymentStatus = 'PARTIAL';
    }

    const subData = {
      user_id: user.id,
      client_id: sub.id_clt,
      service_id: serviceId,
      profile_id: sub.id_profil,
      duration_value: durationValue,
      duration_unit: 'MONTHS',
      agreed_price: agreedPrice,
      amount_paid: amountPaid,
      start_date: startDate,
      end_date: endDate,
      status,
      payment_status: paymentStatus,
      delivered_at: startDate,
      deleted_at: null,
    };

    await prisma.subscription.upsert({
      where: { id: sub.id_subs },
      update: subData,
      create: { id: sub.id_subs, ...subData, created_at: startDate },
    });

    if (amountPaid > 0) {
      const paymentId = deterministicUuid(`v1_subscription_payment:${sub.id_subs}`);
      const payData = {
        user_id: user.id,
        subscription_id: sub.id_subs,
        amount: amountPaid,
        method: paymentMethod,
        paid_at: startDate,
        note: 'Encaissement historique importé depuis sauvegarde V1',
        deleted_at: null,
      };
      await prisma.payment.upsert({
        where: { id: paymentId },
        update: payData,
        create: { id: paymentId, ...payData, created_at: startDate },
      });
    }
  });
  console.log(`+ ${backup.subscriptions.length} abonnements et paiements clients importés.`);

  // 6. Dépenses annexes (Expense)
  await runInChunks(backup.expenses, 20, (exp) => {
    const expDate = parseDateSafe(exp.date_exp, `date_exp (${exp.id_exp})`);
    const category = VALID_EXPENSE_CATEGORIES.has(exp.category_exp) ? exp.category_exp : 'OTHER';
    const expData = {
      user_id: user.id,
      category,
      amount: Math.round(Number(exp.amount_exp) || 0),
      date: expDate,
      description: exp.description_exp ? String(exp.description_exp).trim() : null,
      deleted_at: null,
    };
    return prisma.expense.upsert({
      where: { id: exp.id_exp },
      update: expData,
      create: { id: exp.id_exp, ...expData, created_at: expDate },
    });
  });
  console.log(`+ ${backup.expenses.length} dépenses annexes importées.`);

  // 7. Trace dans le journal d'audit
  await prisma.activityLog.create({
    data: {
      user_id: user.id,
      entity_type: 'IMPORT',
      entity_id: deterministicUuid(`v1_import:${path.basename(filePath)}`),
      action: 'IMPORT_V1_BACKUP',
      details: {
        file: path.basename(filePath),
        clients: backup.clients.length,
        accounts: backup.accounts.length,
        profiles: totalProfiles,
        subscriptions: backup.subscriptions.length,
        expenses: backup.expenses.length,
      },
    },
  });

  console.log('\nImport V1 -> V2 terminé avec succès !');
}

main()
  .catch((err) => {
    console.error('\nErreur lors de l\'import V1 :', err.message || err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });