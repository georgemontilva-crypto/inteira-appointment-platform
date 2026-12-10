import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import BrandLoader from "@/components/BrandLoader";
import { Suspense, lazy, useEffect } from "react";
import { Redirect, Route, Switch } from "wouter";
import ErrorBoundary from "./components/ErrorBoundary";
import { ThemeProvider } from "./contexts/ThemeContext";
import { useAuth } from "./_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { getLoginUrl } from "./const";

/**
 * Cada pantalla se carga cuando se entra a ella, no al abrir la app.
 *
 * Antes el navegador bajaba 1.25 MB de JavaScript antes de pintar la primera
 * pantalla, aunque la persona solo fuera a ver sus citas. Con esto la carga
 * inicial baja a lo mínimo y el resto llega por ruta, que es lo que hace que
 * la app se sienta rápida en celular y con datos móviles.
 */
const Home = lazy(() => import("./pages/Home"));
const NotFound = lazy(() => import("./pages/NotFound"));
const WaitingRoom = lazy(() => import("./pages/WaitingRoom"));
const cargarUserDashboard = () => import("./pages/UserDashboard");
const UserDashboard = lazy(cargarUserDashboard);
const cargarProfessionalDashboard = () => import("./pages/ProfessionalDashboard");
const ProfessionalDashboard = lazy(cargarProfessionalDashboard);
const AdminDashboard = lazy(() => import("./pages/AdminDashboard"));
const cargarProfessionalsList = () => import("./pages/ProfessionalsList");
const ProfessionalsList = lazy(cargarProfessionalsList);
const ProfessionalProfile = lazy(() => import("./pages/ProfessionalProfile"));
const BookAppointment = lazy(() => import("./pages/BookAppointment"));
const RegisterProfessional = lazy(() => import("./pages/RegisterProfessional"));
const Plans = lazy(() => import("./pages/Plans"));
const cargarWalletPage = () => import("./pages/Wallet");
const WalletPage = lazy(cargarWalletPage);
const TermsOfService = lazy(() => import("./pages/TermsOfService"));
const PrivacyPolicy = lazy(() => import("./pages/PrivacyPolicy"));
const cargarUserProfile = () => import("./pages/UserProfile");
const UserProfile = lazy(cargarUserProfile);
const cargarSubscription = () => import("./pages/Subscription");
const Subscription = lazy(cargarSubscription);
const Login = lazy(() => import("./pages/Login"));
const Registro = lazy(() => import("./pages/Registro"));
const RegistroTipo = lazy(() => import("./pages/RegistroTipo"));
const cargarSpecialtiesPage = () => import("./pages/SpecialtiesPage");
const SpecialtiesPage = lazy(cargarSpecialtiesPage);
const cargarSearchSessions = () => import("./pages/SearchSessions");
const SearchSessions = lazy(cargarSearchSessions);
const cargarAppointmentsPage = () => import("./pages/AppointmentsPage");
const AppointmentsPage = lazy(cargarAppointmentsPage);
const ProfessionalsLanding = lazy(() => import("./pages/ProfessionalsLanding"));

/**
 * El símbolo de carga solo aparece al abrir la app. Una vez dentro, pasar de
 * una pantalla a otra no debe mostrarlo: si alguna tarda, se ve el fondo de
 * la app un instante, como en una app instalada.
 */
let appAbierta = false;
function PantallaCargando() {
  return appAbierta ? <div className="app-shell bg-[#F7FAFC]" aria-busy="true" /> : <BrandLoader />;
}

/**
 * Trae por adelantado el código de las pantallas principales y los datos que
 * muestran, en cuanto hay sesión y el navegador está libre. Así cada pestaña
 * abre al instante en vez de pedir su código y sus datos al tocarla.
 */
function Precarga() {
  const { user, loading } = useAuth();
  const utils = trpc.useUtils();
  useEffect(() => {
    appAbierta = true;
  }, []);
  useEffect(() => {
    if (loading) return;
    const tarea = () => {
      cargarSpecialtiesPage();
      cargarSearchSessions();
      cargarProfessionalsList();
      utils.specialty.getAll.prefetch(undefined, { staleTime: 5 * 60_000 }).catch(() => {});
      if (!user) return;
      cargarUserDashboard();
      cargarAppointmentsPage();
      cargarWalletPage();
      cargarUserProfile();
      cargarSubscription();
      utils.user.getAppointments.prefetch().catch(() => {});
      utils.user.getWallet.prefetch().catch(() => {});
      utils.user.getSubscription.prefetch().catch(() => {});
      utils.user.getProfile.prefetch().catch(() => {});
      if (user.role === "professional") {
        cargarProfessionalDashboard();
        utils.professional.getProfile.prefetch().catch(() => {});
      }
    };
    const ric = (window as any).requestIdleCallback as undefined | ((cb: () => void, o?: { timeout: number }) => number);
    const id = ric ? ric(tarea, { timeout: 2500 }) : window.setTimeout(tarea, 800);
    return () => {
      if (ric) (window as any).cancelIdleCallback?.(id);
      else window.clearTimeout(id);
    };
  }, [loading, user?.id, user?.role, utils]);
  return null;
}

// Las especialidades son públicas: quien llega sin sesión puede explorar y
// solo se le pide entrar al apartar. Antes veía aquí la página para asesores
// (con su video obligatorio), que no es lo que buscaba.
function EspecialidadesRoute() {
  const { loading } = useAuth();
  if (loading) return <PantallaCargando />;
  return <SpecialtiesPage />;
}

function PrivateRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <PantallaCargando />;
  // Con getLoginUrl() el destino original (incluido el hash) vuelve después
  // de iniciar sesión: los links de los correos apuntan a rutas privadas.
  if (!user) return <Redirect to={getLoginUrl()} />;
  return <>{children}</>;
}

function RootRedirect() {
  const { isAuthenticated, loading, user } = useAuth();

  useEffect(() => {
    if (loading) return;
    if (!isAuthenticated) {
      window.location.href = "https://inteira.mx/";
    }
  }, [loading, isAuthenticated]);

  if (loading || !isAuthenticated) return (
    <div className="flex items-center justify-center h-screen">
      <img src="https://pub-cc4c932d49594db4a582c5a9a78363f7.r2.dev/imagenes%20carrusel/Inteira-Verde-1.webp" className="h-10 animate-pulse" />
    </div>
  );

  if (user?.role === "professional") return <Redirect to="/panel-profesional" />;
  if (user?.role === "admin") return <Redirect to="/admin" />;
  return <Redirect to="/dashboard" />;
}

function Router() {
  return (
    <Switch>
      {/* Raíz: redirige según sesión (no autenticado → https://inteira.mx/) */}
      <Route path="/" component={RootRedirect} />
      {/* Landing (acceso directo) */}
      <Route path="/landing" component={Home} />
      {/* Landing profesionales */}
      <Route path="/profesionales" component={ProfessionalsLanding} />
      <Route path="/especialidades" component={EspecialidadesRoute} />
      <Route path="/sesiones" component={SearchSessions} />
      <Route path="/especialidades/:slug" component={ProfessionalsList} />
      <Route path="/profesional/:slug" component={ProfessionalProfile} />

      {/* Booking — requiere auth */}
      <Route path="/agendar/:id">
        {(params) => <PrivateRoute><BookAppointment /></PrivateRoute>}
      </Route>

      {/* Registro de profesionales — pública, RegisterProfessional maneja auth internamente */}
      <Route path="/registro-profesional">
        <RegisterProfessional />
      </Route>

      {/* Plans — requiere auth */}
      <Route path="/planes">
        <PrivateRoute><Plans /></PrivateRoute>
      </Route>

      {/* Wallet — requiere auth */}
      <Route path="/wallet">
        <PrivateRoute><WalletPage /></PrivateRoute>
      </Route>

      {/* Profile & Subscription — requiere auth */}
      <Route path="/perfil">
        <PrivateRoute><UserProfile /></PrivateRoute>
      </Route>
      <Route path="/suscripcion">
        <PrivateRoute><Subscription /></PrivateRoute>
      </Route>

      {/* Legal — público */}
      <Route path="/terminos" component={TermsOfService} />
      <Route path="/privacidad" component={PrivacyPolicy} />

      {/* Appointments — requiere auth */}
      <Route path="/citas">
        <PrivateRoute><AppointmentsPage /></PrivateRoute>
      </Route>

      {/* Protected dashboards */}
      <Route path="/dashboard">
        <PrivateRoute><UserDashboard /></PrivateRoute>
      </Route>
      <Route path="/panel-profesional">
        <PrivateRoute><ProfessionalDashboard /></PrivateRoute>
      </Route>
      <Route path="/admin">
        <PrivateRoute><AdminDashboard /></PrivateRoute>
      </Route>

      {/* Auth */}
      <Route path="/sala/:id" component={WaitingRoom} />
      <Route path="/login" component={Login} />
      <Route path="/registro" component={RegistroTipo} />
      <Route path="/registro/usuario" component={Registro} />

      {/* Fallback */}
      <Route path="/404" component={NotFound} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light">
        <TooltipProvider>
          <Toaster richColors position="top-right" />
          <Precarga />
          <Suspense fallback={<PantallaCargando />}>
            <Router />
          </Suspense>
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
