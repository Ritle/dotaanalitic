import LiveView from './views/LiveView.vue';
import { createRouter, createWebHistory } from 'vue-router';
import LoginView from './views/LoginView.vue';
import HomeView from './views/HomeView.vue';
import EntityView from './views/EntityView.vue';
import CompareView from './views/CompareView.vue';
import ScenariosView from './views/ScenariosView.vue';
import ScenarioReportView from './views/ScenarioReportView.vue';
import ScenarioPredictionView from './views/ScenarioPredictionView.vue';
import ForecastJournalView from './views/ForecastJournalView.vue';
import UpcomingView from './views/UpcomingView.vue';
import ScheduleTargetView from './views/ScheduleTargetView.vue';
import { ownerAuth, restoreAuth } from './auth';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', component: LoginView },
    { path: '/', component: HomeView, meta: { requiresAuth: true } },
    { path: '/live', component: LiveView, meta: { requiresAuth: true } },
    { path: '/live/:matchId(\\d+)/draft', name:'live-draft', component: LiveView, meta: { requiresAuth: true } },
    { path: '/upcoming', component: UpcomingView, meta: { requiresAuth: true } },
    { path: '/preparation', component: ()=>import('./views/PreparationInboxView.vue'), meta: { requiresAuth: true } },
    { path: '/tournament-rosters/:id(\\d+)?', component: ()=>import('./views/TournamentRostersView.vue'), meta: { requiresAuth: true } },
    { path: '/schedule-targets/:requestId', component: ScheduleTargetView, meta: { requiresAuth: true } },
    { path: '/forecast-journal', component: ForecastJournalView, meta: { requiresAuth: true } },
    { path: '/monitoring', component: ()=>import('./views/MonitoringView.vue'), meta: { requiresAuth: true } },
    { path: '/compare', name: 'compare', component: CompareView, meta: { requiresAuth: true } },
    { path: '/scenarios', component: ScenariosView, meta: { requiresAuth: true } },
    { path: '/scenarios/:id', component: ScenariosView, meta: { requiresAuth: true } },
    { path: '/scenarios/:id/draft', component: ScenariosView, meta: { requiresAuth: true } },
    { path: '/scenarios/:id/report', component: ScenarioReportView, meta: { requiresAuth: true } },
    { path: '/scenarios/:id/prediction', component: ScenarioPredictionView, meta: { requiresAuth: true } },
    { path: '/teams/:id', name: 'team', component: EntityView, meta: { requiresAuth: true } },
    { path: '/players/:id', name: 'player', component: EntityView, meta: { requiresAuth: true } },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ],
  scrollBehavior(to){return to.hash?{el:to.hash}:undefined;}
});
let restored = false;
router.beforeEach(async to => {
  if (!restored) {
    try { await restoreAuth(); } catch { /* Login view provides retry/error state. */ }
    restored = true;
  }
  if (to.meta.requiresAuth && !ownerAuth.value) return '/login';
  if (to.path === '/login' && ownerAuth.value) return '/';
});
