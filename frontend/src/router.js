import { createRouter, createWebHistory } from 'vue-router'
import LibraryView from './views/LibraryView.vue'
import BrowseView from './views/BrowseView.vue'
import MovieView from './views/MovieView.vue'
import SeriesView from './views/SeriesView.vue'
import WatchView from './views/WatchView.vue'
import UnlockView from './views/UnlockView.vue'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'library', component: LibraryView },
    { path: '/unlock', name: 'unlock', component: UnlockView },
    { path: '/movies', name: 'movies', component: BrowseView },
    { path: '/shows', name: 'shows', component: BrowseView },
    { path: '/tags/:tagId', name: 'tag', component: BrowseView },
    { path: '/movie/:id', name: 'movie', component: MovieView, props: true },
    { path: '/show/:id', name: 'show', component: SeriesView, props: true },
    { path: '/watch/:id', name: 'watch', component: WatchView, props: true },
  ],
  scrollBehavior() {
    return { top: 0 }
  },
})

export default router
