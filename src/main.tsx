import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import App from './App'
import { ensureInitialised } from './db/actions'
import { startApp } from './installApp'
import { startLook } from './theme'
import './styles.css'

startLook()
startApp()
void ensureInitialised().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <HashRouter>
        <App />
      </HashRouter>
    </StrictMode>,
  )
})
