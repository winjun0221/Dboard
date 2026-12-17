import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import App from './App'
import './styles.css'

const queryClient = new QueryClient({
  defaultOptions: {
    // Explorer lists stay as-is until manually refreshed (avoids querying the DB each time)
    queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity },
  },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
