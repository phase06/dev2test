import { createRoot } from 'react-dom/client';
import App from './App';
import { applyTheme, readPref } from './theme';
import '@fontsource/pixelify-sans/500.css';
import '@fontsource/silkscreen/400.css';
import '@fontsource/geist-sans/400.css';
import '@fontsource/geist-sans/500.css';
import '@fontsource/geist-sans/600.css';
import '@fontsource/geist-sans/700.css';
import '@fontsource/geist-mono/400.css';
import './styles.css';

applyTheme(readPref());
createRoot(document.getElementById('root')!).render(<App />);
