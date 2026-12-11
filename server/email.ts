/**
 * Email service for automatic notifications
 * Uses Resend API (or fallback to console logging in dev)
 */
import { SUPPORT_EMAIL, PROFESSIONAL_PENALTY_MXN, REFUND_CREDIT_DAYS, MIN_WITHDRAWAL_MXN } from "@shared/policies";


export interface EmailData {
  to: string;
  subject: string;
  html: string;
  attachments?: Array<{ filename: string; content: string }>;
  /** Con qué cita y usuario se relaciona este correo, para el historial. */
  log?: { type: string; appointmentId?: number | null; userId?: number | null };
}

/**
 * Deja constancia de cada correo (fecha y estado de envío) en emailLogs,
 * ligado a la cita y al usuario cuando se conocen. Nunca detiene el envío.
 */
async function logEmail(data: EmailData, status: "sent" | "failed", errorMessage?: string): Promise<void> {
  try {
    const { getDb } = await import("./db");
    const db = await getDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      (db as any).$client.execute(
        `INSERT INTO emailLogs (recipientEmail, emailType, appointmentId, userId, subject, status, errorMessage, sentAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(data.to).slice(0, 320),
          (data.log?.type ?? "general").slice(0, 64),
          data.log?.appointmentId ?? null,
          data.log?.userId ?? null,
          String(data.subject ?? "").slice(0, 255),
          status,
          errorMessage ? errorMessage.slice(0, 2000) : null,
          status === "sent" ? new Date().toISOString().slice(0, 19).replace("T", " ") : null,
        ],
        (err: any) => { if (err) console.error("[Email] no se pudo registrar el correo:", err?.message); resolve(); }
      );
    });
  } catch (e: any) {
    console.error("[Email] logEmail:", e?.message);
  }
}

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.FROM_EMAIL || "noreply@inteira.mx";
const ENV_APP_URL = (process.env.APP_URL ?? "https://inteira.app").replace(/\/+$/, "");

/**
 * Los datos que escriben los usuarios (nombres, motivos, notas, datos de pago)
 * se insertan en el HTML de los correos. Sin escapar, alguien podía llamarse
 * `<a href="...">Haz clic aquí</a>` y meter un enlace falso en el correo que
 * recibe otra persona. Todas las funciones escapan sus parámetros al entrar.
 */
function escHtml(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function escParams<T>(p: T): T {
  if (!p || typeof p !== "object") return p;
  const out: any = Array.isArray(p) ? [] : {};
  for (const [k, v] of Object.entries(p as any)) out[k] = typeof v === "string" ? escHtml(v) : v;
  return out;
}
/** El asunto es texto plano: se deshace el escapado para que no muestre "&amp;". */
function unescHtml(v: string): string {
  return v.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
}

async function sendEmail(data: EmailData): Promise<boolean> {
  if (!RESEND_API_KEY) {
    console.log(`[Email] DEV MODE - Would send email to ${data.to}:`);
    console.log(`  Subject: ${data.subject}`);
    await logEmail(data, "sent");
    return true;
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `Inteira <${FROM_EMAIL}>`,
        // Una dirección mal escrita en una lista (por ejemplo en ADMIN_EMAIL)
        // hacía que el proveedor rechazara el correo para todos.
        to: (Array.isArray(data.to) ? data.to : data.to.split(","))
          .map((e) => unescHtml(e.trim()))
          .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)),
        subject: unescHtml(data.subject),
        html: data.html,
        ...(data.attachments?.length ? { attachments: data.attachments } : {}),
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      console.error("[Email] Send failed:", error);
      await logEmail(data, "failed", error);
      return false;
    }

    await logEmail(data, "sent");
    return true;
  } catch (error) {
    console.error("[Email] Error sending email:", error);
    await logEmail(data, "failed", String((error as any)?.message ?? error));
    return false;
  }
}

// Email templates
export function baseTemplate(content: string): string {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body { font-family: 'Inter', Arial, sans-serif; background: #f5f7f5; margin: 0; padding: 0; }
        .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 20px rgba(96,117,98,0.12); }
        .header { background: #607562; padding: 24px 40px; text-align: center; }
        .header img { height: 38px; width: auto; object-fit: contain; }
        .body { padding: 40px; }
        .body p { color: #374151; line-height: 1.7; margin: 0 0 16px; }
        .body p a { color: #4d5f4f; font-weight: 600; }
        .btn { display: inline-block; background: #607562; color: #ffffff !important; text-decoration: none !important; padding: 12px 24px; border-radius: 8px; font-weight: 600; font-size: 13px; margin: 20px 0; }
        .info-box { background: #f5f7f5; border-left: 4px solid #607562; padding: 16px 20px; border-radius: 0 8px 8px 0; margin: 20px 0; }
        .info-box p { margin: 4px 0; font-size: 14px; }
        .info-box strong { color: #607562; }
        .footer { background: #f9fafb; padding: 24px 40px; text-align: center; border-top: 1px solid #e5e7eb; }
        .footer p { color: #9ca3af; font-size: 13px; margin: 0; }
        .footer a { color: #607562; text-decoration: none; }
        .divider { height: 1px; background: #e5e7eb; margin: 24px 0; }
      </style>
    </head>
    <body>
      <div style="padding: 24px;">
        <div class="container">
          <div class="header">
            <img src="${ENV_APP_URL}/media/logo-11.png" alt="Inteira" style="height:38px; width:auto; object-fit:contain;">
          </div>
          <div class="body">
            ${content}
          </div>
          <div class="footer">
            <p>© 2026 Inteira. Todos los derechos reservados.</p>
            <p style="margin-top:8px;"><a href="https://inteira.app">inteira.app</a> · <a href="https://inteira.app/privacidad">Privacidad</a> · <a href="https://inteira.app/terminos">Términos</a></p>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;
}

// Shift a Date by the user's own timezone offset (minutes, negative west of UTC —
// e.g. -300 for Colombia, -360 for México) and format it forcing timeZone: "UTC"
// so Intl doesn't apply a second, server-local shift on top of our manual one.
function formatDateTimeForEmail(date: Date, timezoneOffsetMinutes: number) {
  const localDate = new Date(date.getTime() + timezoneOffsetMinutes * 60 * 1000);
  const dateStr = localDate.toLocaleDateString("es-MX", {
    weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
  });
  // 24 horas, como en la app. Con "10:00 a.m." las frases que terminan en
  // la hora quedaban con doble punto ("a las 10:00 a.m..").
  const timeStr = localDate.toLocaleTimeString("es-MX", {
    hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
  });
  return { dateStr, timeStr };
}

// 1. Appointment confirmation
/** Escapa texto que escribe una persona antes de meterlo en el HTML del correo. */
function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Solo se enlazan URLs http(s); cualquier otra cosa se descarta. */
function urlSegura(v: string | null | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Datos de una cita presencial para los correos. */
export type DatosPresencial = {
  clinicAddress: string;
  clinicMapsUrl?: string | null;
  checkinCode?: string | null;
};

function bloquePresencialCliente(d: DatosPresencial): string {
  const maps = urlSegura(d.clinicMapsUrl);
  return `
    <p><strong>Dirección del consultorio:</strong><br>${esc(d.clinicAddress)}</p>
    ${maps ? `<a href="${esc(maps)}" class="btn">Cómo llegar</a>` : ""}
    ${d.checkinCode ? `
    <div class="info-box" style="text-align:center;">
      <p style="margin:0 0 6px;">Tu código de llegada</p>
      <p style="font-size:30px; letter-spacing:8px; font-weight:700; margin:0;">${esc(d.checkinCode)}</p>
      <p style="font-size:13px; color:#6b7280; margin:8px 0 0;">Dáselo a tu especialista al llegar. Así se registra que la sesión se hizo.</p>
    </div>` : ""}
  `;
}

export async function sendAppointmentConfirmation(params: {
  userEmail: string;
  userName: string;
  professionalName: string;
  specialty: string;
  appointmentDate: Date;
  durationMinutes: number;
  videoCallType: string;
  videoCallLink: string;
  timezoneOffsetMinutes: number;
  /** Si viene, la cita es presencial: se muestra dirección y código en vez de la sala. */
  presencial?: DatosPresencial | null;
}): Promise<boolean> {
  params = escParams(params);
  const { dateStr, timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const content = params.presencial
    ? `
    <p>Hola <strong>${esc(params.userName)}</strong>,</p>
    <p>Tu cita <strong>presencial</strong> ha sido confirmada. Aquí están los detalles:</p>
    <div class="info-box">
      <p><strong>Especialista:</strong> ${esc(params.professionalName)}</p>
      <p><strong>Especialidad:</strong> ${esc(params.specialty)}</p>
      <p><strong>Fecha:</strong> ${dateStr}</p>
      <p><strong>Hora:</strong> ${timeStr}</p>
      <p><strong>Duración:</strong> ${params.durationMinutes} minutos</p>
      <p><strong>Modalidad:</strong> Presencial, en consultorio</p>
    </div>
    ${bloquePresencialCliente(params.presencial)}
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">Llega 10 minutos antes. Si necesitas cancelar, hazlo con al menos 4 horas de anticipación desde tu panel de usuario.</p>
  `
    : `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>Tu cita ha sido confirmada exitosamente. Aquí están los detalles:</p>
    <div class="info-box">
      <p><strong>Especialista:</strong> ${params.professionalName}</p>
      <p><strong>Especialidad:</strong> ${params.specialty}</p>
      <p><strong>Fecha:</strong> ${dateStr}</p>
      <p><strong>Hora:</strong> ${timeStr}</p>
      <p><strong>Duración:</strong> ${params.durationMinutes} minutos</p>
      <p><strong>Modalidad:</strong> Videollamada dentro de Inteira</p>
    </div>
    <p>Para unirte a tu cita, haz clic en el siguiente enlace:</p>
    <a href="${params.videoCallLink}" class="btn">Unirse a la videollamada</a>
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">La sala abre 10 minutos antes. Tienes 10 minutos desde la hora de inicio para conectarte; después la sesión se cierra. Si necesitas cancelar, hazlo con al menos 4 horas de anticipación desde tu panel: con menos se descuentan $100 MXN.</p>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: `✅ Cita confirmada con ${params.professionalName} - ${dateStr}`,
    html: baseTemplate(content),
  });
}

// 2. Appointment reminder (24h or 1h before)
export async function sendAppointmentReminder(params: {
  userEmail: string;
  userName: string;
  professionalName: string;
  appointmentDate: Date;
  videoCallLink: string;
  hoursUntil: 24 | 1;
  timezoneOffsetMinutes: number;
}): Promise<boolean> {
  params = escParams(params);
  const { dateStr, timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const timeLabel = params.hoursUntil === 24 ? "mañana" : "en 1 hora";
  const emoji = params.hoursUntil === 24 ? "📅" : "⏰";

  const content = `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>Te recordamos que tienes una cita <strong>${timeLabel}</strong> con <strong>${params.professionalName}</strong>.</p>
    <div class="info-box">
      <p><strong>Fecha:</strong> ${dateStr}</p>
      <p><strong>Hora:</strong> ${timeStr}</p>
      <p><strong>Especialista:</strong> ${params.professionalName}</p>
    </div>
    <a href="${params.videoCallLink}" class="btn">Unirse a la videollamada</a>
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">Asegúrate de tener una conexión estable a internet y un lugar tranquilo para tu consulta.</p>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: `${emoji} Recordatorio: Cita con ${params.professionalName} ${timeLabel}`,
    html: baseTemplate(content),
  });
}

// 3. Professional approval notification
export async function sendProfessionalApproval(params: {
  professionalEmail: string;
  professionalName: string;
  specialty: string;
  approved: boolean;
  rejectionReason?: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = params.approved
    ? `
      <p>Hola <strong>${params.professionalName}</strong>,</p>
      <p>¡Felicitaciones! Tu solicitud de registro como profesional en <strong>Inteira</strong> ha sido <strong style="color:#10B981;">aprobada</strong>.</p>
      <div class="info-box">
        <p><strong>Especialidad:</strong> ${params.specialty}</p>
        <p><strong>Estado:</strong> Activo y visible para los usuarios</p>
      </div>
      <p>Ya puedes configurar tu disponibilidad horaria y comenzar a recibir citas.</p>
      <div class="info-box">
        <p><strong>¿Cómo acceder?</strong></p>
        <p>Ve a <a href="https://inteira.app/login" style="color:#607562;">inteira.app/login</a> e inicia sesión con tu correo <strong>${params.professionalEmail}</strong> y la contraseña que configuraste al registrarte.</p>
        <p style="margin-top:8px;font-size:13px;color:#6b7280;">Si no recuerdas tu contraseña o te registraste sin una, selecciona la pestaña <strong>"Código por email"</strong> en la página de inicio de sesión para recibir un código de acceso.</p>
      </div>
      <a href="https://inteira.app/login" class="btn">Ir a mi panel</a>
    `
    : `
      <p>Hola <strong>${params.professionalName}</strong>,</p>
      <p>Lamentamos informarte que tu solicitud de registro como profesional en <strong>Inteira</strong> no ha sido aprobada en esta ocasión.</p>
      ${params.rejectionReason ? `<div class="info-box"><p><strong>Motivo:</strong> ${params.rejectionReason}</p></div>` : ""}
      <p>Si tienes preguntas o deseas apelar esta decisión, por favor contáctanos a <a href="mailto:soporte@inteira.mx">soporte@inteira.mx</a>.</p>
    `;

  return sendEmail({
    to: params.professionalEmail,
    subject: params.approved
      ? "✅ Tu solicitud como profesional ha sido aprobada - Inteira"
      : "❌ Actualización sobre tu solicitud en Inteira",
    html: baseTemplate(content),
  });
}

// 4. Appointment cancellation (to user)
export async function sendAppointmentCancellation(params: {
  userEmail: string;
  userName: string;
  professionalName: string;
  appointmentDate: Date;
  canceledBy: string;
  hasRefund: boolean;
  credits: number;
  timezoneOffsetMinutes: number;
}): Promise<boolean> {
  params = escParams(params);
  const { dateStr, timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const creditsLine = params.hasRefund
    ? `<p style="color:#16a34a;">✅ Tus <strong>${params.credits} créditos</strong> retenidos serán restituidos a tu wallet.</p>`
    : `<p style="color:#dc2626;">❌ Los <strong>${params.credits} créditos</strong> no serán reembolsados (cancelación con menos de 4 horas de anticipación).</p>`;

  const content = `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>Tu cita ha sido <strong style="color:#EF4444;">cancelada</strong>.</p>
    <div class="info-box">
      <p><strong>Especialista:</strong> ${params.professionalName}</p>
      <p><strong>Fecha:</strong> ${dateStr} a las ${timeStr}</p>
      <p><strong>Cancelada por:</strong> ${params.canceledBy}</p>
    </div>
    ${creditsLine}
    <p>Puedes agendar una nueva cita cuando lo desees.</p>
    <a href="https://inteira.app/especialidades" class="btn">Agendar nueva cita</a>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: `❌ Cita cancelada con ${params.professionalName}`,
    html: baseTemplate(content),
  });
}

// 4b. Appointment cancellation (to professional)
export async function sendAppointmentCancelledToProfessional(params: {
  professionalEmail: string;
  professionalName: string;
  patientName: string;
  appointmentDate: Date;
  canceledBy: "user" | "professional" | "admin";
  timezoneOffsetMinutes: number;
}): Promise<boolean> {
  params = escParams(params);
  const { dateStr, timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const canceledByLabel = params.canceledBy === "user"
    ? "el cliente"
    : params.canceledBy === "professional"
    ? "tú (profesional)"
    : "el administrador";

  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Una cita ha sido <strong style="color:#EF4444;">cancelada</strong> por ${canceledByLabel}.</p>
    <div class="info-box">
      <p><strong>Cliente:</strong> ${params.patientName}</p>
      <p><strong>Fecha:</strong> ${dateStr}</p>
      <p><strong>Hora:</strong> ${timeStr} hrs</p>
    </div>
    <p>El horario quedó disponible nuevamente para nuevas reservas.</p>
    <a href="https://inteira.app/panel-profesional" class="btn">Ver mi panel</a>
  `;

  return sendEmail({
    to: params.professionalEmail,
    subject: `❌ Cita cancelada — ${params.patientName} · ${dateStr}`,
    html: baseTemplate(content),
  });
}

// 5a. Professional earning notification
export async function sendProfessionalEarningNotification(params: {
  professionalEmail: string;
  professionalName: string;
  netAmount: number;
  appointmentId: number;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Tu sesión ha sido marcada como completada. Se han acreditado <strong style="color:#10B981;">$${params.netAmount.toFixed(2)} MXN</strong> a tu wallet.</p>
    <div class="info-box">
      <p><strong>Cita #:</strong> ${params.appointmentId}</p>
      <p><strong>Monto acreditado:</strong> $${params.netAmount.toFixed(2)} MXN</p>
    </div>
    <p>Puedes solicitar un retiro desde tu panel cuando tu saldo sea de al menos $500 MXN.</p>
    <a href="https://inteira.app/wallet" class="btn">Ver mi wallet</a>
  `;

  return sendEmail({
    to: params.professionalEmail,
    subject: `💰 Sesión completada — $${params.netAmount.toFixed(2)} MXN acreditados`,
    html: baseTemplate(content),
  });
}

// 5. Subscription status change
export async function sendSubscriptionUpdate(params: {
  userEmail: string;
  userName: string;
  planName: string;
  status: "activated" | "canceled" | "renewed";
}): Promise<boolean> {
  params = escParams(params);
  const messages = {
    activated: {
      emoji: "🎉",
      title: "¡Suscripción activada!",
      body: `Tu plan <strong>${params.planName}</strong> ha sido activado exitosamente. Ya puedes comenzar a agendar citas con nuestros especialistas.`,
    },
    canceled: {
      emoji: "⚠️",
      title: "Suscripción cancelada",
      body: `Tu plan <strong>${params.planName}</strong> ha sido cancelado. Seguirás teniendo acceso hasta el final del período de facturación actual.`,
    },
    renewed: {
      emoji: "🔄",
      title: "Suscripción renovada",
      body: `Tu plan <strong>${params.planName}</strong> ha sido renovado automáticamente. ¡Gracias por continuar con nosotros!`,
    },
  };

  const msg = messages[params.status];

  const content = `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>${msg.body}</p>
    <a href="https://inteira.app/dashboard" class="btn">Ir a mi dashboard</a>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: `${msg.emoji} ${msg.title} - Inteira`,
    html: baseTemplate(content),
  });
}

// 7. OTP verification email
export async function sendOtpEmail(params: {
  email: string;
  firstName: string;
  code: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola <strong>${params.firstName}</strong>,</p>
    <p>Tu código de verificación para Inteira es:</p>
    <div style="text-align:center; margin: 32px 0;">
      <span style="font-size:42px; font-weight:700; letter-spacing:12px; color:#607562; background:#eef2ee; padding:16px 24px; border-radius:12px; display:inline-block;">${params.code}</span>
    </div>
    <p style="text-align:center; color:#666; font-size:13px;">Este código expira en <strong>10 minutos</strong>. Si no solicitaste esto, ignora este mensaje.</p>
  `;

  return sendEmail({
    to: params.email,
    subject: `${params.code} es tu código de verificación — Inteira`,
    html: baseTemplate(content),
  });
}

// 8. Professional — appointment confirmation (sent to the professional)
export async function sendProfessionalAppointmentConfirmation(params: {
  professionalEmail: string;
  professionalName: string;
  patientName: string;
  appointmentDate: Date;
  durationMinutes: number;
  videoCallLink: string;
  timezoneOffsetMinutes: number;
  /** Si viene, la cita es presencial en su consultorio. */
  presencial?: DatosPresencial | null;
}): Promise<boolean> {
  params = escParams(params);
  const { dateStr, timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const content = `
    <p>Hola <strong>${esc(params.professionalName)}</strong>,</p>
    <p>Tienes una <strong>nueva cita ${params.presencial ? "presencial " : ""}reservada</strong>. Un cliente ha agendado una sesión contigo.</p>
    <div class="info-box">
      <p><strong>Cliente:</strong> ${esc(params.patientName)}</p>
      <p><strong>Fecha:</strong> ${dateStr}</p>
      <p><strong>Hora:</strong> ${timeStr} hrs</p>
      <p><strong>Duración:</strong> ${params.durationMinutes} minutos</p>
      ${params.presencial ? `<p><strong>Lugar:</strong> ${esc(params.presencial.clinicAddress)}</p>` : ""}
    </div>
    ${params.presencial
      ? `<p>Al llegar, el cliente te dará un <strong>código de 4 dígitos</strong>. Regístralo en tu panel, en la cita: es lo que confirma que la sesión se hizo y libera tu pago.</p>`
      : `<p>Recuerda estar disponible 5 minutos antes del inicio de la sesión.</p>`}
    <a href="https://inteira.app/panel-profesional" class="btn">Ver mi panel</a>
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">Si necesitas cancelar, hazlo con al menos 12 horas de anticipación para evitar penalizaciones.</p>
  `;

  return sendEmail({
    to: params.professionalEmail,
    subject: `📅 Nueva cita reservada — ${params.patientName} · ${dateStr} ${timeStr}`,
    html: baseTemplate(content),
  });
}

// 8. Welcome email for new users
export async function sendWelcomeEmail(params: {
  userEmail: string;
  userName: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>¡Bienvenido a <strong>Inteira</strong>! Estamos muy contentos de tenerte aquí.</p>
    <p>En Inteira conectamos personas con especialistas verificados para asesorías personalizadas por videollamada. Así funciona:</p>
    <div class="info-box">
      <p><strong>1. Explora especialistas</strong> — Encuentra profesionales verificados en tu área de interés.</p>
      <p><strong>2. Agenda tu cita</strong> — Elige el horario que mejor te convenga.</p>
      <p><strong>3. Conéctate</strong> — Únete a tu sesión por videollamada integrada, sin apps externas.</p>
    </div>
    <p>Tus primeros créditos te esperan. Comienza explorando nuestros especialistas disponibles.</p>
    <a href="https://inteira.app/especialidades" class="btn">Explorar especialistas</a>
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">¿Tienes preguntas? Escríbenos a <a href="mailto:soporte@inteira.mx" style="color:#607562;">soporte@inteira.mx</a></p>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: `¡Bienvenido a Inteira, ${params.userName}!`,
    html: baseTemplate(content),
  });
}

// 9. Credits purchase confirmation
const PRODUCT_LABELS: Record<string, { kind: "membresía" | "sesión individual"; name: string }> = {
  plan_basic: { kind: "membresía", name: "Plan Básico" },
  plan_pro: { kind: "membresía", name: "Plan Pro" },
  individual_basic: { kind: "sesión individual", name: "Sesión Básica" },
  individual_premium: { kind: "sesión individual", name: "Sesión Premium" },
};

export async function sendCreditsPurchaseConfirmation(params: {
  userEmail: string;
  userName: string;
  credits: number;
  priceMXN: number;
  expiresAt: Date;
  productType?: string;
  userId?: number;
}): Promise<boolean> {
  params = escParams(params);
  const fmt = (d: Date) =>
    d.toLocaleDateString("es-MX", { year: "numeric", month: "long", day: "numeric", timeZone: "America/Mexico_City" });
  const product = PRODUCT_LABELS[params.productType ?? ""];
  const productLine = product ? `${product.kind} ${product.name}` : "créditos";
  const activeLine = product
    ? product.kind === "membresía"
      ? `Ya tienes activa tu membresía <strong>${product.name}</strong>.`
      : `Ya tienes activa tu sesión individual <strong>${product.name}</strong>.`
    : "Tus créditos ya están disponibles.";

  const content = `
    <p>Hola, <strong>${esc(params.userName)}</strong>:</p>
    <p>¡Felicidades! Tu compra se realizó con éxito. ${activeLine}</p>
    <p><strong>Detalles de tu compra</strong></p>
    <div class="info-box">
      <p><strong>Producto:</strong> ${productLine}</p>
      <p><strong>Créditos incluidos:</strong> ${params.credits.toLocaleString("es-MX")}</p>
      <p><strong>Fecha de compra:</strong> ${fmt(new Date())}</p>
      <p><strong>Vigencia de los créditos:</strong> 60 días naturales desde la fecha de compra, hasta el ${fmt(params.expiresAt)}</p>
    </div>
    <p>Ten en cuenta que los créditos no utilizados vencerán al terminar su vigencia. Son personales, no transferibles y no canjeables por dinero. La compra no es transferible ni reembolsable, salvo las devoluciones que correspondan al medio de pago conforme a la ley.</p>
    <p>Tu compra no se renueva ni genera cobros automáticos.</p>
    <p>Por tu seguridad, no pagues a los Asesores fuera de la Plataforma. INTEIRA no puede gestionar reintegros ni reclamaciones por pagos realizados fuera de ella.</p>
    <p>Gracias por elegir INTEIRA.</p>
    <a href="https://inteira.app/especialidades" class="btn">Agendar una sesión</a>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: "¡Tu compra en INTEIRA fue exitosa!",
    html: baseTemplate(content),
    log: { type: "purchase_confirmation", userId: params.userId ?? null },
  });
}

/** La persona canceló su membresía. */
export async function sendMembershipCanceledEmail(params: { to: string; name: string; userId: number }): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola, <strong>${esc(params.name)}</strong>:</p>
    <p>Cancelaste tu membresía. Te vamos a extrañar.</p>
    <p>Tus créditos siguen siendo tuyos y puedes usarlos hasta su fecha de vencimiento; las sesiones que apartes de ahora en adelante se cobran a precio regular.</p>
    <p>La compra no es reembolsable, salvo las devoluciones que correspondan al medio de pago conforme a la ley. Si cambias de opinión, puedes adquirir una membresía de nuevo cuando quieras.</p>
    <a href="https://inteira.app/suscripcion" class="btn">Ver membresías</a>
  `;
  return sendEmail({
    to: params.to,
    subject: "Cancelaste tu membresía. Te extrañaremos",
    html: baseTemplate(content),
    log: { type: "membership_canceled", userId: params.userId },
  });
}

/** Faltan 5 días para que termine la membresía. */
export async function sendMembershipExpiringEmail(params: {
  to: string;
  name: string;
  userId: number;
  planName: string;
  remaining: number;
  expiresAt: Date;
}): Promise<boolean> {
  params = escParams(params);
  const fecha = params.expiresAt.toLocaleDateString("es-MX", {
    year: "numeric", month: "long", day: "numeric", timeZone: "America/Mexico_City",
  });
  const content = `
    <p>Hola, <strong>${esc(params.name)}</strong>:</p>
    <p>Faltan <strong>5 días</strong> para que termine tu membresía <strong>${esc(params.planName)}</strong>.</p>
    <div class="info-box">
      <p><strong>Créditos disponibles:</strong> ${params.remaining.toLocaleString("es-MX")}</p>
      <p><strong>Vigentes hasta:</strong> ${fecha}</p>
    </div>
    <p>Los créditos no utilizados vencen al terminar su vigencia. Tu membresía no se renueva ni genera cobros automáticos: si quieres continuar, puedes adquirirla de nuevo cuando gustes.</p>
    <a href="https://inteira.app/especialidades" class="btn">Agendar una sesión</a>
  `;
  return sendEmail({
    to: params.to,
    subject: "Faltan 5 días para que termine tu membresía",
    html: baseTemplate(content),
    log: { type: "membership_expiring", userId: params.userId },
  });
}

// 10. Admin — new user registration notification
export async function sendAdminNewUserRegistration(params: {
  userName: string;
  userEmail: string;
  adminEmails: string[];
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola,</p>
    <p>Un nuevo usuario se ha registrado en Inteira.</p>
    <div class="info-box">
      <p><strong>Nombre:</strong> ${params.userName}</p>
      <p><strong>Email:</strong> ${params.userEmail}</p>
      <p><strong>Fecha:</strong> ${new Date().toLocaleDateString("es-MX", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Mexico_City" })}</p>
    </div>
    <a href="https://inteira.app/admin" class="btn">Ver panel admin</a>
  `;

  const results = await Promise.all(
    params.adminEmails.map((adminEmail) =>
      sendEmail({
        to: adminEmail,
        subject: "👤 Nuevo usuario registrado en Inteira",
        html: baseTemplate(content),
      })
    )
  );
  return results.every(Boolean);
}

// 11. Appointment reminder — 15 minutes before (to user)
export async function sendAppointmentReminder15min(params: {
  userEmail: string;
  userName: string;
  professionalName: string;
  appointmentDate: Date;
  videoCallLink: string;
  timezoneOffsetMinutes: number;
}): Promise<boolean> {
  params = escParams(params);
  const { timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const content = `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>Tu cita con <strong>${params.professionalName}</strong> comienza en <strong>15 minutos</strong> (${timeStr} hrs).</p>
    <p>Asegúrate de tener lista tu conexión a internet y un lugar tranquilo.</p>
    <a href="${params.videoCallLink}" class="btn">Unirse ahora</a>
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">El enlace de videollamada también está disponible en tu panel de citas.</p>
  `;

  return sendEmail({
    to: params.userEmail,
    subject: `⏰ Tu cita comienza en 15 minutos — ${params.professionalName}`,
    html: baseTemplate(content),
  });
}

// 11b. Appointment reminder — 15 minutes before (to professional)
export async function sendProfessionalReminder15min(params: {
  professionalEmail: string;
  professionalName: string;
  clientName: string;
  appointmentDate: Date;
  videoCallLink: string;
  timezoneOffsetMinutes: number;
}): Promise<boolean> {
  params = escParams(params);
  const { timeStr } = formatDateTimeForEmail(params.appointmentDate, params.timezoneOffsetMinutes);

  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Tu sesión con <strong>${params.clientName}</strong> comienza en <strong>15 minutos</strong> (${timeStr} hrs).</p>
    <p>Recuerda estar disponible y con tu conexión lista antes del inicio.</p>
    <a href="${params.videoCallLink}" class="btn">Unirse ahora</a>
    <div class="divider"></div>
    <p style="font-size:13px; color:#6b7280;">El enlace de videollamada también está disponible en tu panel de especialista.</p>
  `;

  return sendEmail({
    to: params.professionalEmail,
    subject: `⏰ Tu sesión con ${params.clientName} comienza en 15 minutos`,
    html: baseTemplate(content),
  });
}

// 6. Admin — new professional request
export async function sendAdminNewProfessionalRequest(params: {
  adminEmail: string;
  professionalName: string;
  professionalEmail: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola,</p>
    <p>El usuario <strong>${params.professionalName}</strong> (${params.professionalEmail}) ha enviado una solicitud para registrarse como profesional en Inteira.</p>
    <div class="info-box">
      <p><strong>Nombre:</strong> ${params.professionalName}</p>
      <p><strong>Email:</strong> ${params.professionalEmail}</p>
    </div>
    <a href="https://inteira.app/admin" class="btn">Revisar solicitud</a>
  `;

  return sendEmail({
    to: params.adminEmail,
    subject: "Nueva solicitud de profesional — Inteira",
    html: baseTemplate(content),
  });
}

// 12. Credits debited notification (sent when user joins the video call)
export async function sendCreditsDebitedEmail(params: {
  userEmail: string;
  userName: string;
  credits: number;
  appointmentDate: Date;
}): Promise<boolean> {
  params = escParams(params);
  const dateStr = params.appointmentDate.toLocaleDateString("es-MX", {
    weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "America/Mexico_City",
  });
  const content = `
    <p>Hola <strong>${params.userName}</strong>,</p>
    <p>Se han debitado <strong>${params.credits} créditos</strong> de tu wallet por tu sesión del ${dateStr}.</p>
    <div class="info-box">
      <p><strong>Créditos debitados:</strong> ${params.credits}</p>
      <p><strong>Fecha de sesión:</strong> ${dateStr}</p>
    </div>
    <p>Gracias por usar Inteira. Recuerda calificar a tu especialista al finalizar la sesión.</p>
    <a href="https://inteira.app/citas" class="btn">Ver mis citas</a>
  `;
  return sendEmail({
    to: params.userEmail,
    subject: `💳 ${params.credits} créditos debitados — Inteira`,
    html: baseTemplate(content),
  });
}

// 13. Withdrawal request notification to admin
export async function sendWithdrawalRequestEmail(params: {
  adminEmail: string;
  professionalName: string;
  professionalEmail: string;
  amount: number;
  paymentMethod: string;
  paymentDetails: string;
  notes?: string;
}): Promise<boolean> {
  params = escParams(params);
  const methodLabels: Record<string, string> = {
    clabe: "CLABE (transferencia bancaria)",
    binance: "Binance Pay",
    paypal: "PayPal",
    other: "Otro",
  };
  const content = `
    <p>Hola,</p>
    <p>El profesional <strong>${params.professionalName}</strong> ha solicitado un retiro de fondos.</p>
    <div class="info-box">
      <p><strong>Profesional:</strong> ${params.professionalName}</p>
      <p><strong>Email:</strong> ${params.professionalEmail}</p>
      <p><strong>Monto solicitado:</strong> $${params.amount.toLocaleString("es-MX")} MXN</p>
      <p><strong>Método de pago:</strong> ${methodLabels[params.paymentMethod] ?? params.paymentMethod}</p>
      <p><strong>Detalles de pago:</strong> ${params.paymentDetails}</p>
      ${params.notes ? `<p><strong>Nota del profesional:</strong> ${params.notes}</p>` : ""}
      <p><strong>Fecha de solicitud:</strong> ${new Date().toLocaleDateString("es-MX", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Mexico_City" })}</p>
    </div>
    <a href="https://inteira.app/admin" class="btn">Ver panel admin</a>
  `;
  return sendEmail({
    to: params.adminEmail,
    subject: `💸 Nueva solicitud de retiro — ${params.professionalName} $${params.amount.toLocaleString("es-MX")} MXN`,
    html: baseTemplate(content),
  });
}

// 14. Withdrawal rejected notification to professional
export async function sendWithdrawalRejectedEmail(params: {
  professionalEmail: string;
  professionalName: string;
  amount: number;
  adminNote?: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Tu solicitud de retiro de <strong>$${params.amount.toLocaleString("es-MX")} MXN</strong> no pudo ser procesada en esta ocasión.</p>
    ${params.adminNote ? `
    <div class="info-box">
      <p><strong>Motivo:</strong> ${params.adminNote}</p>
    </div>` : ""}
    <p>Tu balance no ha sido modificado. Puedes enviar una nueva solicitud desde tu panel de ganancias cuando lo desees.</p>
    <p>Si tienes dudas, responde a este correo o contáctanos desde la plataforma.</p>
    <a href="https://inteira.app/panel-profesional#ganancias" class="btn">Ver mis ganancias</a>
  `;
  return sendEmail({
    to: params.professionalEmail,
    subject: `❌ Tu solicitud de retiro de $${params.amount.toLocaleString("es-MX")} MXN fue rechazada — Inteira`,
    html: baseTemplate(content),
  });
}

// 15. Withdrawal received confirmation to professional
export async function sendWithdrawalReceivedEmail(params: {
  professionalEmail: string;
  professionalName: string;
  amount: number;
  paymentMethod: string;
  paymentDetails: string;
}): Promise<boolean> {
  params = escParams(params);
  const methodLabels: Record<string, string> = {
    clabe: "CLABE (transferencia bancaria)",
    binance: "Binance Pay",
    paypal: "PayPal",
    other: "Otro",
  };
  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Hemos recibido tu solicitud de retiro. La revisaremos y procesaremos el <strong>próximo lunes</strong>.</p>
    <div class="info-box">
      <p><strong>Monto solicitado:</strong> $${params.amount.toLocaleString("es-MX")} MXN</p>
      <p><strong>Método de pago:</strong> ${methodLabels[params.paymentMethod] ?? params.paymentMethod}</p>
      <p><strong>Detalles:</strong> ${params.paymentDetails}</p>
      <p><strong>Fecha de solicitud:</strong> ${new Date().toLocaleDateString("es-MX", { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Mexico_City" })}</p>
    </div>
    <p>Recibirás otro correo cuando tu retiro haya sido procesado. Si tienes alguna pregunta, responde a este mensaje.</p>
    <a href="https://inteira.app/panel-profesional#ganancias" class="btn">Ver mis ganancias</a>
  `;
  return sendEmail({
    to: params.professionalEmail,
    subject: `📩 Solicitud de retiro recibida — $${params.amount.toLocaleString("es-MX")} MXN`,
    html: baseTemplate(content),
  });
}

// 16. Withdrawal paid confirmation to professional
export async function sendWithdrawalPaidEmail(params: {
  professionalEmail: string;
  professionalName: string;
  amount: number;
  paymentMethod: string;
  attachment?: { base64: string; name: string; mimeType: string };
}): Promise<boolean> {
  params = escParams(params);
  const methodLabels: Record<string, string> = {
    clabe: "CLABE (transferencia bancaria)",
    binance: "Binance Pay",
    paypal: "PayPal",
    other: "Otro",
  };
  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Tu solicitud de retiro ha sido procesada exitosamente. 🎉</p>
    <div class="info-box">
      <p><strong>Monto pagado:</strong> $${params.amount.toLocaleString("es-MX")} MXN</p>
      <p><strong>Método utilizado:</strong> ${methodLabels[params.paymentMethod] ?? params.paymentMethod}</p>
      ${params.attachment ? `<p><strong>Comprobante:</strong> adjunto a este correo (${params.attachment.name})</p>` : ""}
    </div>
    <p>El dinero puede tardar hasta <strong>7 días hábiles</strong> en llegar dependiendo de tu método de pago.</p>
    <p>Si tienes alguna pregunta, responde a este correo o contáctanos desde la plataforma.</p>
    <a href="https://inteira.app/panel-profesional#ganancias" class="btn">Ver mis ganancias</a>
  `;
  return sendEmail({
    to: params.professionalEmail,
    subject: `✅ Tu retiro de $${params.amount.toLocaleString("es-MX")} MXN fue procesado — Inteira`,
    html: baseTemplate(content),
    attachments: params.attachment
      ? [{ filename: params.attachment.name, content: params.attachment.base64 }]
      : [],
  });
}

export async function sendProfessionalRevocationEmail(params: {
  professionalEmail: string;
  professionalName: string;
  reason: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Te informamos que tu acceso como profesional en Inteira ha sido <strong>revocado</strong>.</p>
    <div class="info-box">
      <p><strong>Motivo:</strong> ${params.reason}</p>
    </div>
    <p>Si consideras que esta decisión fue un error o deseas más información, puedes contactarnos en
    <a href="mailto:info@inteira.app" style="color:#607562;">info@inteira.app</a>.</p>
    <p>Gracias por haber formado parte de Inteira.</p>
  `;
  return sendEmail({
    to: params.professionalEmail,
    subject: 'Tu acceso como profesional en Inteira ha sido revocado',
    html: baseTemplate(content),
  });
}

// Confirmation to specialist when their application is received (no account yet)
export async function sendProfessionalApplicationReceived(params: {
  professionalEmail: string;
  professionalName: string;
}): Promise<boolean> {
  params = escParams(params);
  const content = `
    <p>Hola <strong>${params.professionalName}</strong>,</p>
    <p>Hemos recibido tu solicitud para unirte a <strong>Inteira</strong> como especialista. Nuestro equipo la revisará en los próximos días hábiles.</p>
    <div class="info-box">
      <p><strong>¿Qué sigue?</strong></p>
      <p>Una vez aprobada tu solicitud, recibirás un correo con instrucciones para acceder a tu panel de especialista.</p>
    </div>
    <p>Si tienes preguntas, escríbenos a <a href="mailto:soporte@inteira.app">soporte@inteira.app</a>.</p>
  `;
  return sendEmail({
    to: params.professionalEmail,
    subject: "📋 Solicitud recibida — Inteira",
    html: baseTemplate(content),
  });
}


// ═══ Reglas de asistencia, cancelación tardía y saldo (textos aprobados) ═════


type PolicyBase = {
  to: string;
  name: string;
  appointmentId: number;
  userId: number;
  appointmentDate: Date;
  timezoneOffsetMinutes?: number | null;
};

function when(p: PolicyBase) {
  return formatDateTimeForEmail(p.appointmentDate, p.timezoneOffsetMinutes ?? -360);
}

/** "hasta el [fecha y hora de vencimiento]" en la hora del destinatario. */
function expiryText(expiresAt: Date | null | undefined, tz?: number | null): string {
  if (!expiresAt) return "";
  const { dateStr, timeStr } = formatDateTimeForEmail(expiresAt, tz ?? -360);
  return `${dateStr} a las ${timeStr}`;
}

function pendingLine(pending: number, text: (monto: string) => string): string {
  return pending > 0 ? ` ${text(`$${pending} MXN`)}` : "";
}

function policyEmail(p: PolicyBase, type: string, subject: string, paragraphs: string[], cta?: { href: string; label: string }) {
  const content = `
    <p>Hola, <strong>${esc(p.name)}</strong>.</p>
    ${paragraphs.map((t) => `<p>${t}</p>`).join("\n")}
    ${cta ? `<a href="${cta.href}" class="btn">${cta.label}</a>` : ""}
  `;
  return sendEmail({
    to: p.to,
    subject,
    html: baseTemplate(content),
    log: { type, appointmentId: p.appointmentId, userId: p.userId },
  });
}

/** El asesor no se presentó → correo al cliente con su reintegro. */
export function sendProfessionalNoShowToClient(p: PolicyBase & { refunded: number; expiresAt: Date | null }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "professional_no_show_client", "Tu especialista no se conectó — reintegramos tus créditos", [
    `El profesional no se conectó a tu cita del ${dateStr} a las ${timeStr}. Reintegramos <strong>${p.refunded} créditos</strong> a tu cuenta.`,
    `Puedes usarlos durante los ${REFUND_CREDIT_DAYS} días posteriores a este reembolso, hasta el ${expiryText(p.expiresAt, p.timezoneOffsetMinutes)}.`,
  ], { href: "https://inteira.app/wallet", label: "Ver mi wallet" });
}

/** El asesor no se presentó → correo al asesor con el cargo. */
export function sendProfessionalNoShowToProfessional(p: PolicyBase & { clientName: string; charged: number; pending: number; bothAbsent?: boolean }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "professional_no_show_professional", "Registramos que no te conectaste a una cita", [
    `Registramos que no te conectaste a la cita con ${esc(p.clientName)} del ${dateStr} a las ${timeStr}. Se descontaron $${PROFESSIONAL_PENALTY_MXN} MXN de tu wallet.${pendingLine(p.pending, (m) => `Quedó un pago pendiente de ${m}.`)}`,
    ...(p.bothAbsent ? [`${esc(p.clientName)} tampoco se conectó, así que la sesión se cerró sin generar pago.`] : []),
    `Si consideras que hubo un error, contáctanos en <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.`,
  ]);
}

/** El asesor canceló con menos de 4 horas → correo al cliente. */
export function sendProfessionalLateCancelToClient(p: PolicyBase & { professionalName: string; refunded: number; expiresAt: Date | null }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "professional_late_cancel_client", `Tu cita con ${p.professionalName} fue cancelada`, [
    `${esc(p.professionalName)} canceló tu cita del ${dateStr} a las ${timeStr}. Reintegramos <strong>${p.refunded} créditos</strong> a tu cuenta.`,
    `Puedes usarlos durante los ${REFUND_CREDIT_DAYS} días posteriores a este reembolso, hasta el ${expiryText(p.expiresAt, p.timezoneOffsetMinutes)}.`,
  ], { href: "https://inteira.app/especialidades", label: "Agendar nueva cita" });
}

/** El asesor canceló con menos de 4 horas → confirmación del cargo al asesor. */
export function sendProfessionalLateCancelToProfessional(p: PolicyBase & { clientName: string; charged: number; pending: number }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "professional_late_cancel_professional", "Confirmación de cargo por cancelación", [
    `Cancelaste la cita con ${esc(p.clientName)} del ${dateStr} a las ${timeStr} faltando menos de 4 horas. Se descontaron $${PROFESSIONAL_PENALTY_MXN} MXN de tu wallet.${pendingLine(p.pending, (m) => `Quedó un pago pendiente de ${m}.`)}`,
    `Si consideras que hubo un error, contáctanos en <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.`,
  ]);
}

/** El cliente no se presentó → correo al cliente. */
export function sendClientNoShowToClient(p: PolicyBase) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "client_no_show_client", "No registramos tu conexión a la cita", [
    `No registramos tu conexión a la cita del ${dateStr} a las ${timeStr}. La sesión se cerró y se aplicó la política de no-show.`,
    `Si consideras que hubo un error, contáctanos en <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.`,
  ]);
}

/** El cliente no se presentó → correo al asesor. */
export function sendClientNoShowToProfessional(p: PolicyBase & { clientName: string }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "client_no_show_professional", `${p.clientName} no se conectó a la cita`, [
    `${esc(p.clientName)} no se conectó a la cita del ${dateStr} a las ${timeStr}. La sesión se cerró y el pago se procesará conforme a la política de no-show.`,
  ]);
}

/** El cliente canceló con menos de 4 horas → correo al cliente. */
export function sendClientLateCancelToClient(p: PolicyBase & { charged: number; refunded: number; expiresAt: Date | null; pending?: number }) {
  p = escParams(p);
  return policyEmail(p, "client_late_cancel_client", "Cancelaste tu cita con menos de 4 horas", [
    `Por cancelar faltando menos de 4 horas, se descontaron $${p.charged} MXN de tu wallet y reintegramos <strong>${p.refunded} créditos</strong>.`,
    ...(p.refunded > 0 ? [`Puedes usarlos durante los ${REFUND_CREDIT_DAYS} días posteriores a este reembolso, hasta el ${expiryText(p.expiresAt, p.timezoneOffsetMinutes)}.`] : []),
    ...(p.pending && p.pending > 0 ? [`Tienes un pago pendiente de $${p.pending} MXN.`] : []),
  ], { href: "https://inteira.app/wallet", label: "Ver mi wallet" });
}

/** El cliente canceló con menos de 4 horas → correo al asesor. */
export function sendClientLateCancelToProfessional(p: PolicyBase & { clientName: string; credited: number }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "client_late_cancel_professional", `${p.clientName} canceló la cita`, [
    `${esc(p.clientName)} canceló la cita del ${dateStr} a las ${timeStr}, faltando menos de 4 horas. La cancelación quedó registrada en tu historial.`,
    ...(p.credited > 0 ? [`Es por eso que reintegramos $${p.credited} MXN a tu wallet.`] : []),
  ], { href: "https://inteira.app/panel-profesional", label: "Ver mi panel" });
}

/** Saldo insuficiente del asesor: queda un pago pendiente. */
export function sendPendingChargeNotice(p: PolicyBase & { pending: number; reason: string }) {
  p = escParams(p);
  const { dateStr, timeStr } = when(p);
  return policyEmail(p, "pending_charge", "Tienes un pago pendiente en Inteira", [
    `No había saldo suficiente en tu wallet. Tienes un pago pendiente de <strong>$${p.pending} MXN</strong>.`,
    `Motivo: ${esc(p.reason)}. Cita relacionada: ${dateStr} a las ${timeStr}.`,
    `Se descontará de tus próximas ganancias. Consulta el detalle en la sección Ganancias de tu panel.`,
  ], { href: "https://inteira.app/panel-profesional#ganancias", label: "Ver el detalle" });
}

/** El saldo del asesor ya alcanza el mínimo de cobro. */
export function sendWithdrawalAvailableEmail(p: { to: string; name: string; userId: number }) {
  p = escParams(p);
  const content = `
    <p>Hola, <strong>${esc(p.name)}</strong>:</p>
    <p>Si tu saldo disponible es de $${MIN_WITHDRAWAL_MXN} MXN o más, puedes solicitar el cobro desde la plataforma. La opción para solicitarlo estará disponible los lunes.</p>
    <p>Puedes seguir consultando el balance de tus ganancias en tu perfil.</p>
    <p>Los pagos de los usuarios se procesan en pesos mexicanos mediante Stripe, en una página segura. INTEIRA no recibe ni almacena los datos de sus tarjetas; conserva únicamente el identificador del pago, el monto, la moneda y la fecha.</p>
    <p>Para conocer más detalles, consulta los <a href="https://inteira.app/terminos">Términos y Condiciones</a>. Si tienes dudas, escríbenos a <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
    <p>INTEIRA</p>
  `;
  return sendEmail({
    to: p.to,
    subject: "Tu saldo está disponible para solicitar un cobro",
    html: baseTemplate(content),
    log: { type: "withdrawal_available", userId: p.userId },
  });
}

