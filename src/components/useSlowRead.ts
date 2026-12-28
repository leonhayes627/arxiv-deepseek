'use client'

import { useEffect, useState } from 'react'

// Long papers are allowed to finish. Offer a read-only retry, without
// restarting a scan or invalidating a draft just because it took a while.
export function useSlowRead(waiting: boolean, key: string) {
  const [delayed, setDelayed] = useState<string>()
  useEffect(() => {
    setDelayed(undefined)
    if (!waiting) return
    const timer = setTimeout(() => setDelayed(key), 20000)
    return () => clearTimeout(timer)
  }, [waiting, key])
  return waiting && delayed === key
}
