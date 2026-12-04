// ============================================================================
// backend/utils/crypto.js
// Rôle : Chiffrer et déchiffrer les données sensibles (mots de passe comptes,
//        mots de passe Gmail, cartes bancaires, token Telegram) avant de les
//        enregistrer dans PostgreSQL.
// Algorithme : AES-256-GCM (standard bancaire/industrie avec détection
//              d'altération grâce au tag d'authentification).
// ============================================================================

import crypto from 'crypto';

// Nom exact de l'algorithme de chiffrement symétrique authentifié
const ALGORITHM = 'aes-256-gcm';

// Longueur du vecteur d'initialisation (IV) recommandée par le NIST pour GCM : 12 octets
const IV_LENGTH = 12;

/**
 * Récupère et valide la clé secrète depuis les variables d'environnement (.env).
 * Une clé AES-256 doit faire exactement 32 octets = 64 caractères hexadécimaux.
 */
function getEncryptionKey() {
  const hexKey = process.env.ENCRYPTION_KEY;

  // Sécurité : on bloque immédiatement si la clé manque ou est trop courte
  if (!hexKey || hexKey.length !== 64) {
    throw new Error(
      "ENCRYPTION_KEY manquante ou invalide dans .env (64 caractères hexadécimaux requis)."
    );
  }

  // Conversion de la chaîne hexadécimale en Buffer binaire de 32 octets
  return Buffer.from(hexKey, 'hex');
}

/**
 * Chiffre un texte en clair (ex: mot de passe Netflix) en une chaîne sécurisée.
 * Format retourné : "<iv_hex>:<authTag_hex>:<texte_chiffré_hex>"
 *
 * @param {string|null|undefined} plainText - Le secret à protéger
 * @returns {string|null} La chaîne chiffrée ou null si vide
 */
export function encrypt(plainText) {
  // Si le champ est optionnel et vide (ex: pas de carte Visa), on ne chiffre rien
  if (plainText === null || plainText === undefined || plainText === '') {
    return null;
  }

  const key = getEncryptionKey();

  // On génère un IV aléatoire différent à CHAQUE chiffrement :
  // deux mots de passe identiques produiront deux chaînes chiffrées totalement différentes
  const iv = crypto.randomBytes(IV_LENGTH);

  // Création du chiffreur AES-256-GCM
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  // Chiffrement du texte UTF-8 en hexadécimal
  let encrypted = cipher.update(String(plainText), 'utf8', 'hex');
  encrypted += cipher.final('hex');

  // Récupération du tag d'authentification (garantit que personne n'a modifié la donnée en DB)
  const authTag = cipher.getAuthTag().toString('hex');

  // On assemble les 3 morceaux séparés par ":" pour les stocker dans une seule colonne SQL
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/**
 * Déchiffre une chaîne précédemment produite par encrypt().
 *
 * @param {string|null|undefined} encryptedPayload - Format "<iv>:<authTag>:<ciphertext>"
 * @returns {string|null} Le texte en clair original, ou null si vide
 */
export function decrypt(encryptedPayload) {
  if (!encryptedPayload) return null;

  const parts = encryptedPayload.split(':');

  // Sécurité : si le format ne correspond pas à notre structure à 3 parties, on rejette
  if (parts.length !== 3) {
    throw new Error("Format de donnée chiffrée invalide en base de données.");
  }

  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = getEncryptionKey();

  // Reconstruction des buffers binaires à partir de l'hexadécimal
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');

  // Création du déchiffreur et vérification du tag d'authenticité
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  // Déchiffrement : si la clé est mauvaise ou si la donnée a été altérée, final() lève une erreur
  let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}