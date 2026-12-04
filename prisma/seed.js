// ============================================================================
// backend/prisma/seed.js
// Rôle : Initialiser la base de données Neon `dev` (Nero Compta V2) avec :
//        1. Ton compte propriétaire (OWNER) + modèles WhatsApp par défaut
//        2. Un compte vitrine (DEMO) rempli de données réalistes pour la
//           Landing Page / Portfolio (en lecture seule côté API).
// Exécution : node prisma/seed.js (depuis le dossier backend/)
// Note : Ce script est idempotent (si les comptes existent déjà, il ne crée
//        pas de doublons).
// ============================================================================

import 'dotenv/config';
import bcrypt from 'bcryptjs';
import prisma from '../db.js';
import { encrypt } from '../utils/crypto.js';
import { calculateEndDate } from '../utils/dateUtils.js';

/**
 * Liste des 5 modèles WhatsApp créés automatiquement pour tout nouvel utilisateur.
 * Les variables entre accolades ({client}, {service}...) seront remplacées côté frontend.
 */
const DEFAULT_TEMPLATES = [
  {
    type: 'DELIVERY',
    name: 'Livraison accès standard',
    is_default: true,
    content:
      'Bonjour {client},\n\nVoici vos accès {service} :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nCode PIN : {pin}\nValide jusqu\'au : {end_date}\n\nMerci de respecter uniquement votre écran attribué.',
  },
  {
    type: 'REMINDER',
    name: 'Relance avant expiration',
    is_default: true,
    content:
      'Bonjour {client},\n\nVotre abonnement {service} arrive à expiration le {end_date}. Souhaitez-vous le renouveler afin d\'éviter toute coupure ?',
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
      'Bonjour {client},\n\nSauf erreur de notre part, il reste un solde de {remaining} FCFA à régler pour votre abonnement {service}. Merci d\'avance.',
  },
  {
    type: 'SWAP',
    name: 'Changement de compte (Migration)',
    is_default: true,
    content:
      'Bonjour {client},\n\nSuite à une maintenance, nous avons migré votre accès {service} sur un nouveau compte :\nEmail : {email}\nMot de passe : {password}\nÉcran : {profile}\nPIN : {pin}\nVotre date de fin ({end_date}) reste inchangée.',
  },
];

async function main() {
  console.log('Demarrage du seed Nero Compta V2...');

  // --------------------------------------------------------------------------
  // 1. CREATION DU COMPTE OWNER (TOI)
  // On lit les identifiants depuis .env s'ils existent, sinon valeurs dev par defaut
  // --------------------------------------------------------------------------
  const ownerUsername = process.env.SEED_OWNER_USERNAME || 'Nero';
  const ownerPassword = process.env.SEED_OWNER_PASSWORD || 'NeroDev2026!';

  let owner = await prisma.user.findUnique({
    where: { username: ownerUsername },
  });

  if (!owner) {
    // Hachage sécurisé du mot de passe avec 10 tours de sel bcrypt
    const hashedPassword = await bcrypt.hash(ownerPassword, 10);

    owner = await prisma.user.create({
      data: {
        username: ownerUsername,
        email: 'nero@nerocompta.local',
        password_hash: hashedPassword,
        role: 'OWNER',
        currency: 'FCFA',
        alert_days_before: 3,
      },
    });

    // Injection des 5 modèles WhatsApp par défaut pour le compte OWNER
    await prisma.messageTemplate.createMany({
      data: DEFAULT_TEMPLATES.map((tpl) => ({
        ...tpl,
        user_id: owner.id,
      })),
    });

    console.log(`Compte OWNER cree : "${ownerUsername}" (mot de passe dev : "${ownerPassword}")`);
  } else {
    console.log(`Compte OWNER "${ownerUsername}" deja present, etape ignoree.`);
  }

  // --------------------------------------------------------------------------
  // 2. CREATION DU COMPTE DEMO (PORTFOLIO LECTURE SEULE)
  // --------------------------------------------------------------------------
  let demo = await prisma.user.findUnique({
    where: { username: 'demo' },
  });

  if (demo) {
    console.log('Compte DEMO deja present, seed demo ignore.');
    return;
  }

  const demoPasswordHash = await bcrypt.hash('DemoNeroCompta2026!', 10);

  demo = await prisma.user.create({
    data: {
      username: 'demo',
      email: 'demo@nerocompta.app',
      password_hash: demoPasswordHash,
      role: 'DEMO',
      currency: 'FCFA',
      alert_days_before: 5,
    },
  });

  // Modèles WhatsApp du compte DEMO
  await prisma.messageTemplate.createMany({
    data: DEFAULT_TEMPLATES.map((tpl) => ({
      ...tpl,
      user_id: demo.id,
    })),
  });

  // --------------------------------------------------------------------------
  // 3. SERVICES DYNAMIQUES (3 ACCOUNT_BASED + 1 DIRECT SANS COMPTE)
  // --------------------------------------------------------------------------
  const netflix = await prisma.service.create({
    data: {
      user_id: demo.id,
      name: 'Netflix',
      type: 'ACCOUNT_BASED',
      color: '#E50914',
      default_slots_per_profile: 2,
    },
  });

  const prime = await prisma.service.create({
    data: {
      user_id: demo.id,
      name: 'Prime Video',
      type: 'ACCOUNT_BASED',
      color: '#00A8E1',
      default_slots_per_profile: 2,
    },
  });

  const crunchyroll = await prisma.service.create({
    data: {
      user_id: demo.id,
      name: 'Crunchyroll',
      type: 'ACCOUNT_BASED',
      color: '#F47521',
      default_slots_per_profile: 2,
    },
  });

  // Exemple concret de service DIRECT (pas de compte parent ni de profil)
  const orangeData = await prisma.service.create({
    data: {
      user_id: demo.id,
      name: 'Forfait Orange Data',
      type: 'DIRECT',
      color: '#FF7900',
    },
  });

  // --------------------------------------------------------------------------
  // 4. GRILLES TARIFAIRES (MOIS ET JOURS)
  // --------------------------------------------------------------------------
  const planNetflix1M = await prisma.servicePlan.create({
    data: {
      service_id: netflix.id,
      name: '1 Mois Standard',
      duration_value: 1,
      duration_unit: 'MONTHS',
      default_price: 2500,
    },
  });

  const planNetflix3M = await prisma.servicePlan.create({
    data: {
      service_id: netflix.id,
      name: '3 Mois Promo',
      duration_value: 3,
      duration_unit: 'MONTHS',
      default_price: 6500,
    },
  });

  const planPrime1M = await prisma.servicePlan.create({
    data: {
      service_id: prime.id,
      name: '1 Mois Prime',
      duration_value: 1,
      duration_unit: 'MONTHS',
      default_price: 1500,
    },
  });

  // Exemple de forfait en JOURS avec coût d'achat unitaire (marge = 1500 - 1100 = 400 FCFA)
  const planOrange7J = await prisma.servicePlan.create({
    data: {
      service_id: orangeData.id,
      name: 'Pass Internet 7 Jours',
      duration_value: 7,
      duration_unit: 'DAYS',
      default_price: 1500,
      default_cost: 1100,
    },
  });

  // --------------------------------------------------------------------------
  // 5. COMPTES FOURNISSEURS (SECRETS CHIFFRÉS AES-256-GCM) + PROFILS
  // --------------------------------------------------------------------------
  const today = new Date();
  const inFourDays = new Date(today);
  inFourDays.setDate(today.getDate() + 4);

  const accNetflix1 = await prisma.account.create({
    data: {
      user_id: demo.id,
      service_id: netflix.id,
      label: 'Netflix #1 (Principal)',
      email: 'netflix.demo1@example.com',
      // Tous les secrets sont chiffrés avant stockage en base
      password_encrypted: encrypt('DemoPassNetflix1!'),
      gmail_password_encrypted: encrypt('GmailDemo123!'),
      card_info_encrypted: encrypt('Visa Virtuelle **** 4821'),
      default_cost: 8000,
      billing_day: inFourDays.getDate(),
      next_renewal_date: inFourDays,
      status: 'ACTIVE',
      notes: 'Compte stable, renouvelé chaque mois.',
    },
  });

  const accPrime1 = await prisma.account.create({
    data: {
      user_id: demo.id,
      service_id: prime.id,
      label: 'Prime #1',
      email: 'prime.demo1@example.com',
      password_encrypted: encrypt('DemoPassPrime1!'),
      card_info_encrypted: encrypt('Mastercard **** 9910'),
      default_cost: 4500,
      billing_day: 20,
      next_renewal_date: calculateEndDate(today, 15, 'DAYS'),
      status: 'ACTIVE',
    },
  });

  // Exemple de compte mis en PAUSE (ne génère plus de charge mensuelle)
  const accCrunchyPaused = await prisma.account.create({
    data: {
      user_id: demo.id,
      service_id: crunchyroll.id,
      label: 'Crunchyroll #1 (En pause)',
      email: 'crunchy.demo@example.com',
      password_encrypted: encrypt('DemoCrunchy99!'),
      default_cost: 3500,
      billing_day: 5,
      status: 'PAUSED',
      paused_at: new Date(today.getFullYear(), today.getMonth(), 1),
      notes: 'Mis en pause en attendant de nouveaux clients anime.',
    },
  });

  // Historique des vrais paiements fournisseurs (AccountPayment)
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  await prisma.accountPayment.createMany({
    data: [
      {
        user_id: demo.id,
        account_id: accNetflix1.id,
        amount: 8000,
        paid_at: monthStart,
        period_start: monthStart,
        period_end: calculateEndDate(monthStart, 1, 'MONTHS'),
        payment_method: 'Visa **** 4821',
      },
      {
        user_id: demo.id,
        account_id: accPrime1.id,
        amount: 4500,
        paid_at: monthStart,
        period_start: monthStart,
        period_end: calculateEndDate(monthStart, 1, 'MONTHS'),
        payment_method: 'Mastercard **** 9910',
      },
    ],
  });

  // Création des écrans (Profils)
  const profN1 = await prisma.profile.create({
    data: { account_id: accNetflix1.id, name: 'Écran 1', pin_code: '1122', max_slots: 2 },
  });
  const profN2 = await prisma.profile.create({
    data: { account_id: accNetflix1.id, name: 'Écran 2', pin_code: '3344', max_slots: 2 },
  });
  const profP1 = await prisma.profile.create({
    data: { account_id: accPrime1.id, name: 'Profil A', pin_code: '0000', max_slots: 2 },
  });

  // --------------------------------------------------------------------------
  // 6. CLIENTS, ABONNEMENTS (ACTIFS, EXPIRANT, IMPAYÉ, DIRECT) & PAIEMENTS
  // --------------------------------------------------------------------------
  const client1 = await prisma.client.create({
    data: {
      user_id: demo.id,
      name: 'Kevin Mbarga',
      whatsapp_number: '+237690112233',
      note: 'Client fidèle, paie toujours par MTN MoMo',
    },
  });

  const client2 = await prisma.client.create({
    data: {
      user_id: demo.id,
      name: 'Aminata Diallo',
      whatsapp_number: '+237677445566',
      note: 'Aime les packs 3 mois',
    },
  });

  const client3 = await prisma.client.create({
    data: {
      user_id: demo.id,
      name: 'Brice Fotso',
      whatsapp_number: '+237655889900',
      note: 'Reste souvent un petit solde à relancer',
    },
  });

  // Abonnement 1 : Actif et payé intégralement (expire dans 2 jours -> apparaîtra en urgence !)
  const startExpiringSoon = new Date(today);
  startExpiringSoon.setDate(today.getDate() - 28);
  const endExpiringSoon = new Date(today);
  endExpiringSoon.setDate(today.getDate() + 2);

  const sub1 = await prisma.subscription.create({
    data: {
      user_id: demo.id,
      client_id: client1.id,
      service_id: netflix.id,
      plan_id: planNetflix1M.id,
      profile_id: profN1.id,
      duration_value: 1,
      duration_unit: 'MONTHS',
      agreed_price: 2500,
      amount_paid: 2500,
      start_date: startExpiringSoon,
      end_date: endExpiringSoon,
      status: 'ACTIVE',
      payment_status: 'PAID',
      delivered_at: startExpiringSoon,
    },
  });

  // Abonnement 2 : Pack 3 mois payé (Netflix)
  const sub2 = await prisma.subscription.create({
    data: {
      user_id: demo.id,
      client_id: client2.id,
      service_id: netflix.id,
      plan_id: planNetflix3M.id,
      profile_id: profN2.id,
      duration_value: 3,
      duration_unit: 'MONTHS',
      agreed_price: 6500,
      amount_paid: 6500,
      start_date: today,
      end_date: calculateEndDate(today, 3, 'MONTHS'),
      status: 'ACTIVE',
      payment_status: 'PAID',
      delivered_at: today,
    },
  });

  // Abonnement 3 : Paiement PARTIEL (impayé de 1 000 FCFA à recouvrer)
  const sub3 = await prisma.subscription.create({
    data: {
      user_id: demo.id,
      client_id: client3.id,
      service_id: prime.id,
      plan_id: planPrime1M.id,
      profile_id: profP1.id,
      duration_value: 1,
      duration_unit: 'MONTHS',
      agreed_price: 1500,
      amount_paid: 500,
      start_date: today,
      end_date: calculateEndDate(today, 1, 'MONTHS'),
      status: 'ACTIVE',
      payment_status: 'PARTIAL',
      delivered_at: today,
    },
  });

  // Abonnement 4 : Service DIRECT (Forfait Orange 7 jours, sans compte ni profil)
  const sub4Direct = await prisma.subscription.create({
    data: {
      user_id: demo.id,
      client_id: client1.id,
      service_id: orangeData.id,
      plan_id: planOrange7J.id,
      profile_id: null, // Volontairement null car service DIRECT
      duration_value: 7,
      duration_unit: 'DAYS',
      agreed_price: 1500,
      amount_paid: 1500,
      unit_cost: 1100, // Coût réel de l'activation Orange
      start_date: today,
      end_date: calculateEndDate(today, 7, 'DAYS'),
      status: 'ACTIVE',
      payment_status: 'PAID',
      delivered_at: today,
      notes: 'Activation sur le +237690112233',
    },
  });

  // Journal réel des encaissements clients (Payment)
  await prisma.payment.createMany({
    data: [
      {
        user_id: demo.id,
        subscription_id: sub1.id,
        amount: 2500,
        method: 'MTN_MOMO',
        reference: 'MOMO-88412',
        paid_at: startExpiringSoon,
      },
      {
        user_id: demo.id,
        subscription_id: sub2.id,
        amount: 6500,
        method: 'ORANGE_MONEY',
        reference: 'OM-55219',
        paid_at: today,
      },
      {
        user_id: demo.id,
        subscription_id: sub3.id,
        amount: 500,
        method: 'CASH',
        note: 'Avance reçue en espèces',
        paid_at: today,
      },
      {
        user_id: demo.id,
        subscription_id: sub4Direct.id,
        amount: 1500,
        method: 'ORANGE_MONEY',
        paid_at: today,
      },
    ],
  });

  // Dépenses annexes (Expense)
  await prisma.expense.createMany({
    data: [
      {
        user_id: demo.id,
        category: 'FACEBOOK_ADS',
        amount: 5000,
        date: monthStart,
        description: 'Boost publication offres Netflix & Prime',
      },
      {
        user_id: demo.id,
        category: 'INTERNET',
        amount: 2000,
        date: today,
        description: 'Forfait connexion gestion clients',
      },
    ],
  });

  // Entrée initiale dans le journal d'audit (ActivityLog)
  await prisma.activityLog.create({
    data: {
      user_id: demo.id,
      entity_type: 'ACCOUNT',
      entity_id: accCrunchyPaused.id,
      action: 'PAUSED',
      details: { label: accCrunchyPaused.label, reason: 'En attente de demande' },
    },
  });

  console.log('Compte DEMO et donnees realistes crees avec succes !');
}

main()
  .catch((e) => {
    console.error('Erreur pendant le seed :', e);
    process.exit(1);
  })
  .finally(async () => {
    // Fermeture propre de la connexion PostgreSQL
    await prisma.$disconnect();
  });