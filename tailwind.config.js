/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // MINE-OS C+D identity: obsidian/graphite/steel surfaces, slate borders,
        // ice-white text; sand/copper are restrained industrial accents and
        // electric cyan is the intelligence signature.
        ink: {
          950: '#101418',
          900: '#181F24',
          850: '#222C33',
          800: '#29353D',
          750: '#2F3D46',
          700: '#34434B',
          600: '#42535C',
          500: '#54666F',
          400: '#84919A',
          300: '#AAB5BC',
          200: '#CBD6DB',
          100: '#EAF0F2',
          50: '#F5F9FA',
        },
        paper: {
          DEFAULT: '#EAF0F2',
          dim: '#AAB5BC',
          dark: '#222C33',
        },
        brand: {
          sand: '#C6B99D',
          copper: '#B87945',
          cyan: '#20D6E8',
        },
        signal: {
          blue: '#20D6E8',
          cyan: '#20D6E8',
          cyanBright: '#7AE7F5',
          teal: '#B87945',
          green: '#22C55E',
          amber: '#F5A623',
          red: '#EF4444',
          violet: '#A78BFA',
        },
      },
      fontFamily: {
        sans: ['Inter', '"Inter var"', 'Segoe UI', 'system-ui', '-apple-system', 'sans-serif'],
        display: ['"Space Grotesk"', 'Inter', 'sans-serif'],
        mono: ['"IBM Plex Mono"', 'SFMono-Regular', 'Consolas', '"Liberation Mono"', 'monospace'],
      },
      fontSize: {
        '2xs': ['0.6875rem', { lineHeight: '1rem' }],
      },
      boxShadow: {
        panel: '0 1px 0 0 rgba(255,255,255,0.04) inset, 0 12px 30px -18px rgba(0,0,0,0.9)',
        lift: '0 24px 60px -30px rgba(0,0,0,0.85)',
      },
      backgroundImage: {
        'grid-fine':
          'linear-gradient(to right, #29353D 1px, transparent 1px), linear-gradient(to bottom, #29353D 1px, transparent 1px)',
      },
      keyframes: {
        pulseSoft: {
          '0%,100%': { opacity: '0.35' },
          '50%': { opacity: '0.9' },
        },
        sweep: {
          '0%': { transform: 'translateX(-100%)' },
          '100%': { transform: 'translateX(100%)' },
        },
      },
      animation: {
        'pulse-soft': 'pulseSoft 2.4s ease-in-out infinite',
        sweep: 'sweep 2.6s linear infinite',
      },
    },
  },
  plugins: [],
};
