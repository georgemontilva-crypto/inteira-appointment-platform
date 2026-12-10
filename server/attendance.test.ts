import { describe, expect, it } from "vitest";
import { computeOverlapMinutes, decideGrace } from "./attendance";
import { ageFromBirthDate, isWithdrawalDay } from "../shared/policies";

const t = (min: number) => new Date(Date.UTC(2027, 0, 4, 15, min, 0));
const fila = (role: "user" | "professional" | "unknown", desde: number, hasta: number | null = null) => ({
  role,
  joinedAt: t(desde),
  leftAt: hasta === null ? null : t(hasta),
});
const base = {
  remoteOk: true as boolean | null,
  hasRoom: true,
  userClickedJoin: false,
  professionalClickedJoin: false,
  minutesPastDeadline: 1,
};

describe("decideGrace — quién se conectó a los 10 minutos", () => {
  it("ambos en la sala: la sesión sigue", () => {
    expect(decideGrace({ ...base, remoteOk: null, rows: [fila("user", 1), fila("professional", 2)] }).outcome).toBe("both_present");
  });
  it("solo el cliente: asesor ausente", () => {
    expect(decideGrace({ ...base, rows: [fila("user", 0)] }).outcome).toBe("professional_absent");
  });
  it("solo el asesor: cliente ausente", () => {
    expect(decideGrace({ ...base, rows: [fila("professional", 0)] }).outcome).toBe("user_absent");
  });
  it("nadie, y Daily confirma la sala vacía: ambos ausentes", () => {
    expect(decideGrace({ ...base, rows: [] }).outcome).toBe("both_absent");
  });

  it("nadie, pero Daily no respondió: se reintenta, no se penaliza", () => {
    expect(decideGrace({ ...base, remoteOk: false, rows: [] }).outcome).toBe("retry");
  });
  it("Daily sigue sin responder pasados 20 minutos: revisión manual", () => {
    expect(decideGrace({ ...base, remoteOk: false, minutesPastDeadline: 25, rows: [] }).outcome).toBe("needs_review");
  });
  it("sin sala de video: revisión manual", () => {
    expect(decideGrace({ ...base, hasRoom: false, rows: [] }).outcome).toBe("needs_review");
  });
  it("el asesor pulsó Entrar pero no quedó en la sala: revisión, no cargo", () => {
    expect(decideGrace({ ...base, professionalClickedJoin: true, rows: [fila("user", 0)] }).outcome).toBe("needs_review");
  });
  it("el cliente pulsó Entrar pero no quedó en la sala: revisión, no cobro", () => {
    expect(decideGrace({ ...base, userClickedJoin: true, rows: [fila("professional", 0)] }).outcome).toBe("needs_review");
  });
  it("los dos pulsaron Entrar y Daily no registró a nadie: revisión (posible falla de plataforma)", () => {
    expect(decideGrace({ ...base, userClickedJoin: true, professionalClickedJoin: true, rows: [] }).outcome).toBe("needs_review");
  });
  it("alguien entró sin identificarse: revisión", () => {
    expect(decideGrace({ ...base, rows: [fila("unknown", 0), fila("user", 1)] }).outcome).toBe("needs_review");
  });
});

describe("computeOverlapMinutes", () => {
  it("cuenta solo el tiempo en que coincidieron", () => {
    expect(computeOverlapMinutes([fila("professional", 0, 50), fila("user", 5, 45)], t(60))).toBe(40);
  });
  it("una sesión sin salida registrada llega hasta el final de la cita", () => {
    expect(computeOverlapMinutes([fila("professional", 0), fila("user", 30)], t(60))).toBe(30);
  });
  it("si nunca coincidieron es cero", () => {
    expect(computeOverlapMinutes([fila("professional", 0, 5), fila("user", 8, 20)], t(60))).toBe(0);
  });
});

describe("reglas compartidas", () => {
  it("edad: cumple 18 justo hoy", () => {
    const hoy = new Date(Date.UTC(2026, 11, 10));
    expect(ageFromBirthDate("2008-12-10", hoy)).toBe(18);
    expect(ageFromBirthDate("2008-12-11", hoy)).toBe(17);
  });
  it("edad: rechaza fechas imposibles", () => {
    expect(ageFromBirthDate("2000-02-31")).toBeNull();
    expect(ageFromBirthDate("ayer")).toBeNull();
  });
  it("cobro: solo los lunes, en hora del centro de México", () => {
    // Lunes 14-dic-2026 05:30 UTC todavía es domingo 23:30 en México.
    expect(isWithdrawalDay(new Date(Date.UTC(2026, 11, 14, 5, 30)))).toBe(false);
    expect(isWithdrawalDay(new Date(Date.UTC(2026, 11, 14, 6, 30)))).toBe(true);
    // Martes 15-dic 05:30 UTC sigue siendo lunes 23:30 en México.
    expect(isWithdrawalDay(new Date(Date.UTC(2026, 11, 15, 5, 30)))).toBe(true);
    expect(isWithdrawalDay(new Date(Date.UTC(2026, 11, 15, 6, 30)))).toBe(false);
  });
});
