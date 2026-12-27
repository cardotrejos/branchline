import * as Effect from 'effect/Effect'
import {start} from './runtime'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist-mono'
import './theme.css'
import { App } from './App'
import {takeSignInError} from './github-login'

start(Effect.sync(()=>createRoot(document.getElementById('root')!).render(<StrictMode><App initialError={takeSignInError()} /></StrictMode>)))
