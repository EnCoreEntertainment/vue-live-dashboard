import { createPinia } from 'pinia';
import { createApp } from 'vue';
import App from './App.vue';
import './styles.css';
import { useItemsStore } from './stores/items';

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);

const store = useItemsStore(pinia);
window.__liveDashboard = {
  snapshot: () => store.debugSnapshot(),
};

app.mount('#app');
