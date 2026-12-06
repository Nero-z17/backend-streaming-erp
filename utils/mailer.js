// ============================================================================
// backend/utils/mailer.js
// Rôle : Envoyer de vrais emails HTML professionnels (code OTP de validation
//        à 6 chiffres) via Nodemailer (SMTP Gmail / Brevo / Resend).
// Sécurité : En développement local, si SMTP_USER/SMTP_PASS ne sont pas encore
//            configurés, le code est affiché proprement dans la console backend
//            pour te permettre de tester immédiatement sans bloquer.
// ============================================================================

import nodemailer from 'nodemailer';

/**
 * Crée le transporteur SMTP à partir des variables de backend/.env.
 */
function createTransporter() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null;
  }

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

/**
 * Envoie le code OTP à 6 chiffres dans un email HTML aux couleurs de Nero Compta.
 *
 * @param {string} toEmail - Adresse email réelle du nouvel utilisateur
 * @param {string} otpCode - Code à 6 chiffres en clair (valable 15 minutes)
 */
export async function sendVerificationOtpEmail(toEmail, otpCode) {
  const transporter = createTransporter();

  // Mode secours dev : si le SMTP n'est pas encore configuré, on affiche le code dans le terminal
  if (!transporter) {
    console.log('====================================================');
    console.log(`[MAILER DEV] SMTP non configuré. Code OTP pour ${toEmail} : ${otpCode}`);
    console.log('====================================================');
    return { devFallback: true };
  }

  const html = `
  <div style="background:#090B0A;padding:36px 16px;font-family:Inter,Arial,sans-serif;color:#F2F5F3;">
    <div style="max-width:480px;margin:0 auto;background:#101311;border:1px solid #232A25;border-radius:16px;padding:32px;">
      <div style="font-size:20px;font-weight:800;letter-spacing:-0.02em;margin-bottom:20px;">
        Nero <span style="color:#2FDD72;">Compta</span>
      </div>
      <h1 style="font-size:22px;margin:0 0 10px;color:#F2F5F3;">Confirmez votre adresse email</h1>
      <p style="font-size:14px;line-height:1.6;color:#B6C0B9;margin:0 0 24px;">
        Voici votre code de vérification personnel pour finaliser la création de votre espace Nero Compta :
      </p>
      <div style="background:#161A17;border:1px solid #2FDD72;border-radius:12px;padding:18px;text-align:center;letter-spacing:10px;font-size:30px;font-weight:800;font-family:'JetBrains Mono',monospace;color:#2FDD72;">
        ${otpCode}
      </div>
      <p style="font-size:12px;color:#8B968F;margin:20px 0 0;line-height:1.5;">
        Ce code expire dans <strong>15 minutes</strong>. Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.
      </p>
    </div>
  </div>
  `;

  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: toEmail,
    subject: `${otpCode} — Votre code de vérification Nero Compta`,
    text: `Votre code de vérification Nero Compta est : ${otpCode} (valable 15 minutes).`,
    html,
  });

  return { sent: true };
}