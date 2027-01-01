/**
 * How large a green may be drawn during a round.
 *
 * The Rules of Golf (interpretation to Rule 4.3a) limit any image of a putting
 * green used in play to 3/8 inch for 5 yards, 1:480, on paper or on a screen, and
 * forbid magnifying it. Browsers cannot report a screen's true size: a CSS "inch"
 * is just 96 px. Every phone packs more than that into a real inch (about 115 on
 * the largest Android display setting, 130-165 usually), so 96 px to the inch
 * always comes out smaller than the limit there, by about a third. Monitors can
 * go down to about 80, so wide screens get 72.
 */
export const RULES_SCALE = 480

const PHONE_MAX_SHORT_SIDE = 600

/**
 * CSS pixels per ground metre for an in-round green.
 * @param screenShortSide the screen's shorter side in CSS px
 * @param pinchZoom the page's current pinch zoom, divided out so zooming cannot enlarge the green
 */
export function rulesPxPerMetre(screenShortSide: number, pinchZoom = 1): number {
  const pxPerInch = screenShortSide <= PHONE_MAX_SHORT_SIDE ? 96 : 72
  return ((pxPerInch / 25.4) * 1000) / RULES_SCALE / Math.max(1, pinchZoom)
}
