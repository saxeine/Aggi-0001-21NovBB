import animate from 'tailwindcss-animate';
import config from './tailwind.config.json' with { type: 'json' };

/**
 * Real Tailwind build config, replacing the cdn.tailwindcss.com <script> that
 * used to live in index.html. A CDN <script> meant: (a) the entire UI depended on
 * a third-party host being reachable at runtime, (b) Tailwind compiled CSS in the
 * browser on every load (visible flash + startup cost), (c) no offline support.
 *
 * The theme is kept in tailwind.config.json so it can be diffed/validated; this
 * file adds the plugin that the old inline config referenced implicitly.
 */
export default {
  ...config,
  // No safelist: every utility in this codebase is written as a complete literal
  // class name, so the content scanner finds all of them. A colour safelist was
  // tried and produced 11.5k rules / 1.4MB CSS (131KB gzip) versus 2.7k rules /
  // 219KB (33KB gzip) without it. If a future change composes class names
  // dynamically, add the narrowest possible pattern here rather than a colour cube.
  safelist: [],
  plugins: [animate],
};
