import { createApp } from 'vue';
import './styles/index.css';
import App from './App.vue';
import { appConfigStore } from './features/settings/store.ts';
import { applyConfigToDom } from './features/settings/apply.ts';
import { setLang } from './i18n/index.ts';

// Apply theme / typography / language before first paint to avoid a flash.
setLang(appConfigStore.config.lang);
applyConfigToDom(appConfigStore.config);

createApp(App).mount('#app');
