import { createRoot } from 'react-dom/client';
import App from './App';
import { ProveedorUI } from './componentes/ui';
import './estilos.css';

createRoot(document.getElementById('root')).render(
  <ProveedorUI>
    <App />
  </ProveedorUI>
);
