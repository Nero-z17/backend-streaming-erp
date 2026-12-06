// ============================================================================
// backend/index.js
// Rôle : Point d'entrée principal du serveur API Nero Compta V2.
//        - Charge les variables d'environnement (.env) dès la ligne 1
//        - Monte les middlewares de sécurité (CORS, JSON, JWT, protection DEMO)
//        - Branche tous les modules de routes V2
// ============================================================================

import 'dotenv/config';
import express from 'express';
import cors from 'cors';

import { verifyToken, blockDemoWrites } from './middleware/auth.js';

// Importation de tous les modules de routes V2
import aiRoutes from './routes/ai.js';
import authRoutes from './routes/auth.js';
import servicesRoutes from './routes/services.js';
import accountsRoutes from './routes/accounts.js';
import clientsRoutes from './routes/clients.js';
import subscriptionsRoutes from './routes/subscriptions.js';
import expensesRoutes from './routes/expenses.js';
import dashboardRoutes from './routes/dashboard.js';
import settingsRoutes from './routes/settings.js';
import telegramAlertsRoutes from './routes/telegramAlerts.js';

const app = express();

// Configuration CORS : en prod on peut restreindre via CORS_ORIGIN (liste séparée par virgules)
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
  : null;

app.use(
  cors({
    origin: allowedOrigins || true,
    credentials: true,
  })
);

// Parsing JSON natif d'Express
app.use(express.json());

// ----------------------------------------------------------------------------
// 1. ROUTES PUBLIQUES
// ----------------------------------------------------------------------------
app.get('/', (req, res) => {
  res.send('Serveur Nero Compta V2 en ligne.');
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', app: 'Nero Compta V2', timestamp: new Date().toISOString() });
});

app.use('/api/auth', authRoutes);

// Alertes Telegram (authentifiées par CRON_SECRET dans la route)
app.use('/api/alertes-telegram', telegramAlertsRoutes);

// ----------------------------------------------------------------------------
// 2. ROUTES PROTÉGÉES (JWT obligatoire + blocage des écritures en mode DEMO)
// ----------------------------------------------------------------------------
const protectedMiddlewares = [verifyToken, blockDemoWrites];

app.use('/api/ai', verifyToken, aiRoutes);
app.use('/api/services', ...protectedMiddlewares, servicesRoutes);
app.use('/api/accounts', ...protectedMiddlewares, accountsRoutes);
app.use('/api/clients', ...protectedMiddlewares, clientsRoutes);
app.use('/api/subscriptions', ...protectedMiddlewares, subscriptionsRoutes);
app.use('/api/expenses', ...protectedMiddlewares, expensesRoutes);
app.use('/api/dashboard', ...protectedMiddlewares, dashboardRoutes);
app.use('/api/settings', ...protectedMiddlewares, settingsRoutes);

// ----------------------------------------------------------------------------
// 3. LANCEMENT DU SERVEUR
// ----------------------------------------------------------------------------
const PORT = process.env.PORT || 5001;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Nero Compta V2 API demarree sur http://localhost:${PORT}`);
});