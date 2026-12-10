import { useLocation } from "wouter";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "../components/DashboardLayout";
import { useState, useMemo } from "react";
import { motion } from "framer-motion";
import {
  Brain, Apple, Leaf, Heart, Users, Compass, Stethoscope,
  Scale, TrendingUp, DollarSign, Mic2, Sparkles, Sun, GraduationCap,
  Briefcase, Globe, Activity, HandHeart, Smile, BookOpen, HeartHandshake,
  Pill, HeartPulse, Baby, PersonStanding, Dumbbell, Salad,
  Moon, Music, Palette, Microscope, FlaskConical, Bone,
  Eye, Ear, Hand, Frown, Laugh, MessageCircle, ShieldCheck,
  Sprout, TreePine, Waves, Wind, Flame, Snowflake, Coffee,
  Trophy, Lightbulb, Puzzle, BrainCircuit, Syringe, Zap,
  Sunset, HeartCrack, Bandage, Droplets, ShieldPlus,
  Footprints, Bike, Wheat, Carrot, Grape, Citrus,
  Feather, Flower, Flower2, TestTube, Award, Star, Search,
  Target, X, CalendarSearch, MapPin, Video,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type React from "react";

type CategoryKey = "salud_mental" | "salud_fisica" | "negocios" | "educacion" | "legal" | "creatividad" | "otros";

const CATEGORIES: { key: CategoryKey; label: string; Icon: React.ElementType }[] = [
  { key: "salud_mental",  label: "Salud Mental",    Icon: Brain },
  { key: "salud_fisica",  label: "Salud Física",    Icon: HeartPulse },
  { key: "negocios",      label: "Negocios",        Icon: TrendingUp },
  { key: "educacion",     label: "Educación",       Icon: GraduationCap },
  { key: "legal",         label: "Legal",           Icon: Scale },
  { key: "creatividad",   label: "Creatividad",     Icon: Palette },
  { key: "otros",         label: "Otros",           Icon: Sparkles },
];

const ICON_COMPONENTS: Record<string, React.ElementType> = {
  Brain, BrainCircuit, HeartPulse, Heart, HeartHandshake, HeartCrack,
  Smile, Frown, Laugh, MessageCircle, Stethoscope, Pill, Syringe,
  Microscope, FlaskConical, TestTube, Bone, Eye, Ear, Hand, Bandage,
  ShieldPlus, ShieldCheck, Dumbbell, PersonStanding, Bike, Footprints,
  Activity, Zap, Apple, Salad, Wheat, Carrot, Grape, Citrus, Coffee,
  Droplets, Leaf, Flower, Flower2, Sprout, TreePine, Feather, Waves,
  Wind, Flame, Snowflake, Sun, Moon, Sunset, Baby, GraduationCap,
  BookOpen, Lightbulb, Puzzle, Target, Trophy, Award, Star, Briefcase,
  TrendingUp, DollarSign, Scale, Globe, Compass, Users, HandHeart,
  Music, Palette, Mic2, Sparkles,
};

const NAME_ICON_COMPONENTS: Record<string, React.ElementType> = {
  "Psicología":               Brain,
  "Salud mental":             Brain,
  "Legal":                    Scale,
  "Emprendimiento":           TrendingUp,
  "Negocios":                 Briefcase,
  "Finanzas":                 DollarSign,
  "Idiomas":                  Mic2,
  "Idiomas y cultura":        Globe,
  "Imagen Personal":          Sparkles,
  "Vocación":                 Compass,
  "Orientación vocacional":   GraduationCap,
  "Coaching de vida":         Sun,
  "Mindfulness y meditación": Leaf,
  "Nutrición":                Apple,
  "Terapia de pareja":        HeartHandshake,
  "Familia":                  Heart,
  "Trabajo social":           HandHeart,
  "Recursos Humanos":         Users,
  "Desarrollo personal":      Smile,
  "Educación":                BookOpen,
  "Bienestar":                Activity,
};

function resolveIconComponent(iconKey: string | null | undefined, name: string): React.ElementType {
  if (iconKey && ICON_COMPONENTS[iconKey]) return ICON_COMPONENTS[iconKey];
  if (NAME_ICON_COMPONENTS[name]) return NAME_ICON_COMPONENTS[name];
  return Stethoscope;
}

const CATEGORY_KEYWORDS: Record<CategoryKey, string[]> = {
  salud_mental: [
    "psicología", "psicologia", "coaching de vida", "desarrollo personal",
    "mindfulness", "meditación", "meditacion", "guía espiritual", "guia espiritual",
    "guía motivacional", "guia motivacional", "bienestar", "salud mental",
    "terapia", "ansiedad", "depresión", "depresion",
  ],
  salud_fisica: [
    "nutrición", "nutricion", "dermatólogo", "dermatologo", "gastroenterólogo",
    "gastroenterologo", "medicina integral", "salud física", "salud fisica",
    "fisioterapia", "medicina", "enfermería", "enfermeria",
  ],
  negocios: [
    "asesor financiero", "finanzas", "coach deportivo", "mercadotecnia",
    "emprendimiento", "negocios", "marketing", "inversiones", "contabilidad",
    "recursos humanos", "liderazgo",
  ],
  educacion: [
    "inglés", "ingles", "francés", "frances", "lenguaje de señas", "lenguaje de senas",
    "oratoria", "idiomas", "educación", "educacion", "matemáticas", "matematicas",
    "tutorías", "tutorias",
  ],
  legal: [
    "abogado", "legal", "orientación vocacional", "orientacion vocacional",
    "derecho", "notaría", "notaria", "asesoría legal", "asesoria legal",
  ],
  creatividad: [
    "diseño gráfico", "diseno grafico", "desarrollo web", "desarrollo app",
    "maquillaje", "asesor de imagen", "imagen personal", "fotografía", "fotografia",
    "diseño", "diseno", "arte", "moda",
  ],
  otros: [],
};

/** Portada de las especialidades sin foto: dos tonos por categoría. */
const CATEGORY_COVER: Record<CategoryKey, [string, string]> = {
  salud_mental: ["#3d4e3f", "#7c9580"],
  salud_fisica: ["#2f4a52", "#6f9aa3"],
  negocios:     ["#4d3b29", "#a7774e"],
  educacion:    ["#2f3d5c", "#7386b0"],
  legal:        ["#3b3350", "#8577a8"],
  creatividad:  ["#57303f", "#b0748a"],
  otros:        ["#3a4038", "#8a978c"],
};

const CATEGORY_FALLBACK_BG: Record<CategoryKey | "default", string> = {
  salud_mental:  "#1e2e28",
  salud_fisica:  "#1a2a3a",
  negocios:      "#281e14",
  educacion:     "#1a2234",
  legal:         "#221830",
  creatividad:   "#2e1824",
  otros:         "#1e2220",
  default:       "#1e2220",
};

function classifySpecialty(name: string): CategoryKey {
  const lower = name.toLowerCase();
  for (const [key, keywords] of Object.entries(CATEGORY_KEYWORDS) as [CategoryKey, string[]][]) {
    if (key === "otros") continue;
    if (keywords.some((kw) => lower.includes(kw))) return key;
  }
  return "otros";
}

const STATIC_SPECIALTIES = [
  { id: 1, slug: "psicologia",      name: "Psicología",      description: "Bienestar mental y emocional con psicólogos certificados.", icon: null },
  { id: 2, slug: "emprendimiento",  name: "Emprendimiento",  description: "Asesoría para emprendedores y startups en crecimiento.",    icon: null },
  { id: 3, slug: "finanzas",        name: "Finanzas",        description: "Consultoría financiera personal y empresarial.",             icon: null },
  { id: 4, slug: "idiomas",         name: "Idiomas",         description: "Clases con profesores nativos y certificados.",              icon: null },
  { id: 5, slug: "imagen-personal", name: "Imagen Personal", description: "Consultoría de imagen, estilo y presencia personal.",        icon: null },
  { id: 6, slug: "legal",           name: "Legal",           description: "Asesoría legal en diversas áreas del derecho.",              icon: null },
  { id: 7, slug: "vocacion",        name: "Vocación",        description: "Orientación vocacional y desarrollo profesional.",           icon: null },
];

const gridVariants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.04 } },
};

const cardVariants = {
  hidden: { opacity: 0, y: 12 },
  show:   { opacity: 1, y: 0, transition: { duration: 0.22 } },
};

export default function SpecialtiesPage() {
  const [, navigate] = useLocation();
  const [search, setSearch] = useState("");
  const [activeCategory, setActiveCategory] = useState<CategoryKey | "all">("all");

  const { data: specialties, isPlaceholderData } = trpc.specialty.getAll.useQuery(undefined, {
    placeholderData: STATIC_SPECIALTIES,
    staleTime: 5 * 60 * 1000,
  });

  const allSpecialties: any[] = specialties ?? [];
  const visibleSpecialties = isPlaceholderData
    ? allSpecialties
    : allSpecialties.filter((s) => (s.professionalCount ?? 0) > 0);

  const withCategory = useMemo(
    () => visibleSpecialties.map((s) => ({ ...s, category: classifySpecialty(s.name) })),
    [visibleSpecialties]
  );

  // Si la categoría elegida no tiene nada, se muestran igual todas las
  // disponibles en vez de dejar la pantalla vacía: quien entró buscando una
  // consulta prefiere ver qué hay a quedarse sin opciones.
  const { filtered, cayoEnRespaldo } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const porBusqueda = withCategory.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q)
    );
    if (activeCategory === "all") return { filtered: porBusqueda, cayoEnRespaldo: false };

    const porCategoria = porBusqueda.filter((s) => s.category === activeCategory);
    if (porCategoria.length > 0) return { filtered: porCategoria, cayoEnRespaldo: false };
    return { filtered: porBusqueda, cayoEnRespaldo: porBusqueda.length > 0 };
  }, [withCategory, search, activeCategory]);

  const activeCategories = useMemo(() => {
    const present = new Set(withCategory.map((s) => s.category));
    return CATEGORIES.filter((c) => present.has(c.key));
  }, [withCategory]);

  return (
    <DashboardLayout>
      <div className="bg-white min-h-full">
        {/* ── Búsqueda y categorías: siempre igual de compactas y fijas arriba.
            Antes este bloque cambiaba de tamaño al deslizar y el contenido
            saltaba. ── */}
        <div className="sticky top-0 z-20 bg-white border-b border-gray-100">
          <div className="max-w-7xl mx-auto w-full px-4 md:px-6 py-3 space-y-2.5">
            <div className="relative">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar especialidad…"
                aria-label="Buscar especialidad"
                className="w-full h-11 pl-10 pr-10 rounded-full text-base md:text-sm bg-gray-50 border border-gray-200 outline-none focus:bg-white focus:ring-2 focus:ring-[#607562]/20 focus:border-[#607562]/40 transition-colors"
              />
              {search && (
                <button
                  onClick={() => setSearch("")}
                  aria-label="Borrar búsqueda"
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-9 h-9 flex items-center justify-center text-gray-400 hover:text-gray-600"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div
              className="flex gap-2 overflow-x-auto scrollbar-none -mx-4 px-4 md:mx-0 md:px-0"
              role="group"
              aria-label="Filtrar por categoría"
            >
              <button
                onClick={() => setActiveCategory("all")}
                aria-pressed={activeCategory === "all"}
                className={`flex-shrink-0 h-9 px-4 rounded-full text-sm font-medium transition-colors ${
                  activeCategory === "all"
                    ? "bg-[#607562] text-white"
                    : "bg-white border border-gray-200 text-gray-600 hover:border-[#607562] hover:text-[#607562]"
                }`}
              >
                Todas
              </button>
              {activeCategories.map((cat) => (
                <button
                  key={cat.key}
                  onClick={() => setActiveCategory(activeCategory === cat.key ? "all" : cat.key)}
                  aria-pressed={activeCategory === cat.key}
                  className={`flex-shrink-0 flex items-center gap-1.5 h-9 px-4 rounded-full text-sm font-medium transition-colors ${
                    activeCategory === cat.key
                      ? "bg-[#607562] text-white"
                      : "bg-white border border-gray-200 text-gray-600 hover:border-[#607562] hover:text-[#607562]"
                  }`}
                >
                  <cat.Icon className="w-4 h-4" />
                  {cat.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="max-w-7xl mx-auto w-full px-4 md:px-6 py-5 space-y-7">
          {/* ── Especialidades ── */}
          <section aria-labelledby="esp-titulo">
            <div className="flex items-baseline justify-between mb-3">
              <h1 id="esp-titulo" className="text-lg font-semibold text-gray-900">Especialidades</h1>
              {filtered.length > 0 && (
                <p className="text-xs text-gray-400">
                  {filtered.length} {search || activeCategory !== "all" ? (filtered.length === 1 ? "encontrada" : "encontradas") : (filtered.length === 1 ? "disponible" : "disponibles")}
                </p>
              )}
            </div>

            {filtered.length === 0 ? (
              <div className="text-center py-12 text-gray-400 rounded-2xl border border-dashed border-gray-200">
                <Search className="w-9 h-9 mx-auto mb-3 opacity-30" aria-hidden="true" />
                <p className="text-sm text-gray-500">No encontramos especialidades con «{search}»</p>
                <button
                  onClick={() => { setSearch(""); setActiveCategory("all"); }}
                  className="text-sm text-[#607562] font-medium mt-2 hover:underline"
                >
                  Quitar filtros
                </button>
              </div>
            ) : (
              <>
                {cayoEnRespaldo && (
                  <p className="text-xs text-gray-500 mb-3">
                    No hay especialidades en{" "}
                    <span className="font-medium">
                      {CATEGORIES.find((c) => c.key === activeCategory)?.label ?? "esa categoría"}
                    </span>
                    . Estas son todas las disponibles:
                  </p>
                )}
                {/* En el teléfono, carrusel horizontal: la tarjeta siguiente
                    asoma para indicar que se desliza. En pantallas anchas, rejilla. */}
                {/* La clave incluye si son datos provisionales: al llegar los
                    reales el carrusel se crea de nuevo y empieza desde el
                    principio (si no, el navegador seguía a la tarjeta en la
                    que estaba y arrancaba desplazado). */}
                <motion.div
                  key={`${search}-${activeCategory}-${isPlaceholderData ? "p" : "r"}`}
                  className="flex gap-3 overflow-x-auto snap-x snap-mandatory scroll-px-4 scrollbar-none -mx-4 px-4 pb-1 md:grid md:grid-cols-2 lg:grid-cols-3 md:gap-4 md:overflow-visible md:mx-0 md:px-0 md:pb-0"
                  variants={gridVariants}
                  initial="hidden"
                  animate="show"
                >
                  {filtered.map((s: any) => {
                    const IconComp = resolveIconComponent(s.icon, s.name);
                    const cover = CATEGORY_COVER[s.category as CategoryKey] ?? CATEGORY_COVER.otros;
                    const conFoto = !!(s as any).imageUrl;
                    return (
                      <motion.a
                        key={s.id}
                        href={`/especialidades/${(s as any).slug || s.id}`}
                        variants={cardVariants}
                        whileHover={{ y: -3 }}
                        onClick={(e) => { e.preventDefault(); navigate(`/especialidades/${(s as any).slug || s.id}`); }}
                        className="relative snap-start flex-shrink-0 w-[78%] max-w-[300px] h-[210px] md:w-auto md:max-w-none md:h-[220px] rounded-[20px] overflow-hidden cursor-pointer group block"
                        style={{ background: `linear-gradient(140deg, ${cover[0]} 0%, ${cover[1]} 100%)` }}
                      >
                        {conFoto ? (
                          <>
                            <div
                              className="absolute inset-0 bg-cover bg-center transition-transform duration-300 group-hover:scale-105"
                              style={{ backgroundImage: `url(${(s as any).imageUrl})` }}
                            />
                            <div
                              className="absolute inset-0"
                              style={{ background: "linear-gradient(to top, rgba(20,26,20,0.88) 0%, rgba(20,26,20,0.35) 45%, rgba(20,26,20,0.15) 100%)" }}
                            />
                          </>
                        ) : (
                          /* Sin foto: portada propia de la especialidad, con su
                             símbolo en grande y el color de su categoría. */
                          <>
                            <IconComp
                              aria-hidden="true"
                              strokeWidth={1}
                              className="absolute -right-6 -bottom-6 w-44 h-44 text-white/15 transition-transform duration-300 group-hover:scale-105"
                            />
                            <div className="absolute -top-10 -left-10 w-40 h-40 rounded-full bg-white/10" />
                          </>
                        )}

                        <div className="relative h-full flex flex-col justify-between p-[18px] z-10">
                          <div className="flex justify-between items-start">
                            <div className="w-9 h-9 rounded-[10px] bg-white/20 backdrop-blur-sm flex items-center justify-center">
                              <IconComp className="w-[17px] h-[17px] text-white" />
                            </div>
                            {(s.professionalCount ?? 0) > 0 && (
                              <span className="bg-black/30 backdrop-blur-sm text-white text-[11px] px-2.5 py-1 rounded-full font-medium">
                                {s.professionalCount} {s.professionalCount === 1 ? "especialista" : "especialistas"}
                              </span>
                            )}
                          </div>
                          <div>
                            <h2 className="text-[17px] font-semibold text-white leading-snug">{s.name}</h2>
                            {s.description && (
                              <p className="text-xs text-white/75 mt-1 line-clamp-2">{s.description}</p>
                            )}
                          </div>
                        </div>
                      </motion.a>
                    );
                  })}
                </motion.div>
              </>
            )}
          </section>

          {/* ── Agendar por horario: quien sabe cuándo puede, pero no con quién ── */}
          <section aria-labelledby="horario-titulo">
            <h2 id="horario-titulo" className="text-lg font-semibold text-gray-900">Agenda por horario</h2>
            <p className="text-sm text-gray-500 mb-3">Mira los horarios libres y elige cómo quieres tu sesión.</p>
            <div className="grid grid-cols-3 gap-2">
              {[
                { etiqueta: "Todas", detalle: "Online y presencial", Icon: CalendarSearch, href: "/sesiones" },
                { etiqueta: "Online", detalle: "Por videollamada", Icon: Video, href: "/sesiones?modalidad=online" },
                { etiqueta: "Presencial", detalle: "En consultorio", Icon: MapPin, href: "/sesiones?modalidad=presencial" },
              ].map((m) => (
                <a
                  key={m.etiqueta}
                  href={m.href}
                  onClick={(e) => { e.preventDefault(); navigate(m.href); }}
                  className="flex flex-col items-start gap-2 rounded-2xl border border-gray-200 bg-white p-3.5 hover:border-[#607562]/50 active:bg-gray-50 transition-colors"
                >
                  <span className="w-9 h-9 rounded-xl bg-[#607562]/10 text-[#607562] flex items-center justify-center">
                    <m.Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                  </span>
                  <span>
                    <span className="block text-sm font-semibold text-gray-900">{m.etiqueta}</span>
                    <span className="block text-[11px] text-gray-500 leading-tight mt-0.5">{m.detalle}</span>
                  </span>
                </a>
              ))}
            </div>
          </section>

          {/* ── ¿Cómo funciona? ── */}
          <section aria-labelledby="como-titulo" className="pb-4">
            <h2 id="como-titulo" className="text-lg font-semibold text-gray-900 mb-3">¿Cómo funciona?</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {[
                { n: "1", title: "Elige una especialidad", desc: "O ve directo a los horarios libres." },
                { n: "2", title: "Elige especialista y horario", desc: "Con su perfil, calificación y modalidad a la vista." },
                { n: "3", title: "Aparta tu sesión", desc: "La confirmas con tus créditos y te llega por correo." },
              ].map(({ n, title, desc }) => (
                <div key={n} className="flex gap-3 items-start">
                  <div className="w-8 h-8 rounded-full bg-[#607562] text-white text-sm font-semibold flex items-center justify-center flex-shrink-0">
                    {n}
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">{title}</p>
                    <p className="text-xs text-gray-500 mt-0.5">{desc}</p>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </DashboardLayout>
  );
}
