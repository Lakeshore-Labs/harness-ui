// @harness-ui/orb: the chat as an orb, over harness-ui's AgentProvider, and the shapes it may take.
export { shortPlainAnswer } from "./caption"
export { Orb, Glass, orbPlacement, type Corner, type OrbCall, type OrbProps, type OrbVoice } from "./orb"
export type { MenuOptions } from "./orb-menu"
// motion's, for a host's own shapes as the orb's use it.
export { useReducedMotion } from "motion/react"
export {
  Rings,
  Ripple,
  Solids,
  Stars,
  Swarm,
  Threads,
  type FormProps,
  type State,
} from "./orb-forms"
