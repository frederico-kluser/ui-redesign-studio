// Loosely typed on purpose: the demo has no node_modules, so it must not import
// tailwindcss types. Discovery only reads the object literal.
const config = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: '#0B0E13',
        surface: '#141922',
        'surface-elevated': '#1B2230',
        text: '#E8ECF4',
        'text-muted': '#8B96A9',
        accent: '#5B8CFF',
        border: '#232C3B',
        positive: '#35C98B',
        negative: '#FF6B6B'
      },
      borderRadius: { control: '12px', card: '18px' },
      fontFamily: { sans: ['Inter', 'system-ui', 'sans-serif'], mono: ['Roboto Mono', 'monospace'] },
      boxShadow: { card: '0 18px 40px -32px rgba(0,0,0,0.9)' }
    }
  }
};

export default config;
