/**
 * CORS policy for web and Capacitor WebView clients.
 * Capacitor Android commonly sends Origin: https://localhost.
 * CLIENT_ORIGIN may contain comma-separated production web origins.
 */
const DEFAULT_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

// Capacitor's Android WebView origin (and compatible custom schemes).
const CAPACITOR_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
  'ionic://localhost',
]);

export function buildCorsOptions(clientOrigin = '') {
  const configured = String(clientOrigin || '')
    .split(',')
    .map(value => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const allowed = new Set([
    ...CAPACITOR_ORIGINS,
    ...(process.env.NODE_ENV === 'production' ? [] : DEFAULT_DEV_ORIGINS),
    ...configured,
  ]);

  return {
    origin(origin, callback) {
      const normalized = String(origin || '').replace(/\/$/, '');
      // Native/server-to-server requests may omit Origin.
      if (!origin || allowed.has(normalized)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    optionsSuccessStatus: 204,
  };
}
