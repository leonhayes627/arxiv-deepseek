const paths = {
  tool: 'M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM9 8h6m-6 6 2 2 4-5',
  book: 'M12 6c-3-2-6-2.1-10-1v14c4-1.2 7-1 10 1 3-2 6-2.2 10-1V5c-4-1.1-7-1-10 1Zm0 0v14M5.5 9h3M5.5 12h3m7-3h3m-3 3h3',
  sliders: 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h6m4 0h8M7 4v4h4V4ZM13 10v4h4v-4ZM9 16v4h4v-4Z',
  close: 'M6 6l12 12M6 18 18 6',
  search: 'M17.4 17.4 22 22M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.8 1.8M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.8-1.8',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  back: 'M20 12H4m7-7-7 7 7 7',
  external: 'M14 4h6v6m0-6-9 9m-1-8H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4',
  file: 'M14 2.5H6a2 2 0 0 0-2 2v15A2 2 0 0 0 6 22h12a2 2 0 0 0 2-2V9l-6-6.5ZM14 3v6h6M8 12.5h8M8 16.5h6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  chevron: 'm9 5 7 7-7 7',
  filter: 'M3 5h18m-15 7h12m-9 7h6',
  check: 'M4 12.5 9 18 20 6',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14v3',
  history: 'M3 5v5h5M3.8 10A8.5 8.5 0 1 1 5 17M12 7v5l3 2',
  pause: 'M8 5v14m8-14v14',
}
export default function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>
}
