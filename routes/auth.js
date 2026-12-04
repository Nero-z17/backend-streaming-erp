// ============================================================================
// backend/routes/auth.js
// Rôle : Gérer la connexion classique (OWNER/USER), la connexion 1-clic au
//        mode Démo Portfolio, et la vérification de session (/verify).
// Sécurité : La route publique /register a été volontairement supprimée pour
//            empêcher n'importe qui de créer un compte sur ton serveur.
// ============================================================================

import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../db.js';
import { verifyToken } from '../middleware/auth.js';

const router = express.Router();

/**
 * Génère un jeton JWT signé contenant l'ID, le nom d'utilisateur et le rôle.
 * Durée : 7 jours pour le propriétaire, 24h pour une session démo.
 */
function signAuthToken(user) {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET manquant dans .env.");
  }

  const expiresIn = user.role === 'DEMO' ? '24h' : '7d';

  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
    },
    secret,
    { expiresIn }
  );
}

/**
 * POST /api/auth/login
 * Connexion classique par username + password sur la table User V2.
 */
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    // Validation basique des champs reçus
    if (!username || !password) {
      return res.status(400).json({ error: "Identifiant et mot de passe requis." });
    }

    // Recherche de l'utilisateur dans PostgreSQL (nouvelle table User)
    const user = await prisma.user.findUnique({
      where: { username: username.trim() },
    });

    // Même message d'erreur si l'utilisateur n'existe pas ou si le mot de passe est faux
    // (évite qu'un attaquant puisse deviner quels noms d'utilisateur existent)
    if (!user) {
      return res.status(401).json({ error: "Identifiants invalides." });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: "Identifiants invalides." });
    }

    const token = signAuthToken(user);

    // On renvoie le token + le profil public (jamais password_hash ni telegram_bot_token)
    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
        currency: user.currency,
      },
    });
  } catch (error) {
    console.error('[Auth Login] Erreur :', error);
    res.status(500).json({ error: "Erreur interne lors de la connexion." });
  }
});

/**
 * POST /api/auth/demo
 * Connexion 1-clic au compte vitrine DEMO depuis la Landing Page.
 * Le compte DEMO est protégé en lecture seule par blockDemoWrites.
 */
router.post('/demo', async (req, res) => {
  try {
    // On récupère le premier utilisateur ayant le rôle DEMO dans la base
    const demoUser = await prisma.user.findFirst({
      where: { role: 'DEMO' },
    });

    if (!demoUser) {
      return res.status(404).json({
        error: "Le mode démo n'est pas encore initialisé sur ce serveur.",
      });
    }

    const token = signAuthToken(demoUser);

    res.json({
      token,
      user: {
        id: demoUser.id,
        username: demoUser.username,
        role: demoUser.role,
        currency: demoUser.currency,
      },
    });
  } catch (error) {
    console.error('[Auth Demo] Erreur :', error);
    res.status(500).json({ error: "Impossible d'ouvrir la session démo." });
  }
});

/**
 * GET /api/auth/verify
 * Appelé par le frontend au chargement (F5) pour vérifier que la session est
 * toujours valide et récupérer les préférences à jour de l'utilisateur.
 */
router.get('/verify', verifyToken, async (req, res) => {
  try {
    // On vérifie que l'utilisateur existe toujours en base
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        currency: true,
        alert_days_before: true,
        telegram_chat_id: true,
      },
    });

    if (!user) {
      return res.status(401).json({ error: "Compte utilisateur introuvable." });
    }

    res.status(200).json({ valid: true, user });
  } catch (error) {
    console.error('[Auth Verify] Erreur :', error);
    res.status(500).json({ error: "Erreur lors de la vérification de session." });
  }
});

export default router;