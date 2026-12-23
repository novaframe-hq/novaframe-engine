# NovaFrame engine — design guidelines

The native engine's compact dark/blue control panel is separate from the green marketplace and from user-selected wallpaper artwork.

- [Panel styles](src/style.css) and [panel markup](src/index.html) are the implementation source. Use the self-hosted Outfit typography and existing panel controls, spacing and state colours rather than copying marketing styling.
- Preserve the compact collapsed control and usable expanded state; keep settings, feedback and destructive controls understandable, focusable and legible over different wallpaper content.
- Verify actual size and placement, scale factors/display changes, contrast, keyboard/pointer interaction, paused/reduced-motion states and native package behavior. Use an isolated native test environment; don't alter the user's active wallpaper, login items or scheme association without explicit authority.
- Wallpapers remain visually varied and follow their own rendering contract; a marketplace design change does not prescribe native colours or artwork.

## Interaction motion

- Where applicable, prefer smooth dropdown/menu, accordion and disclosure expansion and collapse, with a subtle chevron/arrow transition and consistent hover/focus feedback. Keep transitions short (roughly 150–220 ms, ease-in-out where appropriate), responsive and performance-safe; preserve keyboard operation, correct ARIA state, focus behavior and native fallback. Respect reduced motion (instant interaction), and avoid adding an animation dependency solely for these controls.
- Where appropriate, use gentle ease-in-out smooth scrolling for same-page CTA/button and anchor navigation, accounting for sticky/fixed-header offsets so targets and focus are visible. Preserve natural wheel, touch, keyboard and native navigation, use instant movement under reduced motion, and do not globally hijack scrolling; header persistence is design-specific, not a universal rule.
- Aim for smooth 60fps opening and closing of dropdowns, menus, accordions and disclosures on a representative device (about 16.7ms per frame at 60Hz). Check both directions and rapid reversal, minimize unnecessary layout/paint work, and retain instant/native reduced-motion fallback. Treat 60fps as a tested target, not a universal hardware guarantee.

## Interface hierarchy and copy

- Avoid eyebrow labels above headings by default. Use one only if it adds real customer value, necessary context, or useful semantic step/index/status information; let the main heading stand on its own and avoid redundant microcopy.
- For comparable table, list and pricing rows, align labels, values and actions vertically, use equal heights and consistent horizontal padding where content permits, and wrap naturally on narrow screens. Subtle hover feedback may improve scanning even on informational rows, without implying clickability, adding focus/tab stops or causing layout shifts.
