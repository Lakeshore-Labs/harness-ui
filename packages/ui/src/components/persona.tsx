"use client";

import type React from "react";
import { useEffect } from "react";
import { cn } from "@harness-ui/ui/lib/utils";

export type PersonaState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "asleep";

export type PersonaVariant =
  | "obsidian"
  | "mana"
  | "opal"
  | "halo"
  | "glint"
  | "command";

export interface PersonaProps extends React.ComponentProps<"div"> {
  /**
   * Called once, when the persona is on the page. AI SDK Elements calls it
   * when its Rive file has loaded; this one has nothing to load.
   */
  onReady?: () => void;
  /**
   * What the assistant is doing: `idle` breathes, `listening` draws
   * ripples in, `thinking` churns, `speaking` pulses like a voice, and
   * `asleep` dims and slows. A change eases from one to the next.
   *
   * @default "idle"
   */
  state?: PersonaState;
  /**
   * The look. `obsidian` (a cut stone), `halo` (a ring of light), `glint`
   * (a sparkle) and `command` (a terminal key) are drawn in the theme's
   * foreground; `mana` (a drop of fluid) and `opal` (a glass orb) in its
   * primary.
   *
   * @default "obsidian"
   */
  variant?: PersonaVariant;
}

/** The listening ripples, a third of a beat apart. */
const RIPPLES = ["[--persona-i:0]", "[--persona-i:1]", "[--persona-i:2]"];

/** The currents inside mana and opal: the primary's two neighbours and its tint, a third of a lap apart. */
const CURRENTS = [
  "[--persona-c:var(--persona-hue-a)] [--persona-i:0]",
  "[--persona-c:var(--persona-hue-b)] [--persona-i:1]",
  "[--persona-c:var(--persona-tint)] [--persona-i:2]",
];

/** The cursor's three cells, the middle one the loudest bar. */
const CELLS = [
  "[--persona-i:0] [--persona-m:0.7]",
  "[--persona-i:1] [--persona-m:1]",
  "[--persona-i:2] [--persona-m:0.75]",
];

/** A point `r` from the centre of the 100 × 100 box, at `deg` (0° right, 90° down). */
const at = (deg: number, r: number) => {
  const rad = (deg * Math.PI) / 180;
  return `${Number((50 + r * Math.cos(rad)).toFixed(2))},${Number((50 + r * Math.sin(rad)).toFixed(2))}`;
};

/**
 * The stone's 18 facets: six kites from the rim, six star facets between
 * them, and the six faces of a low pyramid on top. Each faces its angle
 * (`--persona-f`), has a base tone (`--persona-b`) and stands off the
 * stone by its share of the gap (`--persona-e`).
 */
const FACETS = [0, 1, 2, 3, 4, 5].flatMap((k) => {
  const rim = -90 + 60 * k;
  return [
    {
      key: `kite-${k}`,
      points: [at(rim, 47), at(rim + 60, 47), at(rim + 30, 24)].join(" "),
      style: {
        "--persona-b": 0.03,
        "--persona-e": 1,
        "--persona-f": `${rim + 30}deg`,
      },
    },
    {
      key: `star-${k}`,
      points: [at(rim - 30, 24), at(rim, 47), at(rim + 30, 24)].join(" "),
      style: {
        "--persona-b": 0,
        "--persona-e": 0.85,
        "--persona-f": `${rim}deg`,
      },
    },
    {
      key: `top-${k}`,
      points: ["50,50", at(rim + 30, 24), at(rim + 90, 24)].join(" "),
      style: {
        "--persona-b": 0.1,
        "--persona-e": 0.45,
        "--persona-f": `${rim + 60}deg`,
      },
    },
  ];
});

const PersonaRipples = () => (
  <span className="persona-ripples">
    {RIPPLES.map((ring) => (
      <span
        className={cn(
          "persona-ripple motion-safe:animate-persona-ripple",
          ring
        )}
        key={ring}
      />
    ))}
  </span>
);

const PersonaObsidian = () => (
  <>
    <span className="persona-shadow" />
    <svg
      aria-hidden="true"
      className="persona-obsidian size-full"
      viewBox="0 0 100 100"
    >
      {FACETS.map((facet) => (
        <polygon
          className="persona-facet"
          key={facet.key}
          points={facet.points}
          style={facet.style as React.CSSProperties}
        />
      ))}
    </svg>
  </>
);

const PersonaMana = () => (
  <>
    <span className="persona-mana-glow" />
    <span className="persona-mana">
      {CURRENTS.map((color) => (
        <span className={cn("persona-mana-current", color)} key={color} />
      ))}
      <span className="persona-mana-sheen" />
    </span>
  </>
);

const PersonaOpal = () => (
  <>
    <span className="persona-opal-glow" />
    <span className="persona-opal">
      {CURRENTS.map((color) => (
        <span className={cn("persona-opal-patch", color)} key={color} />
      ))}
      <span className="persona-opal-core" />
      <span className="persona-opal-churn" />
      <span className="persona-opal-spec" />
    </span>
  </>
);

const PersonaHalo = () => (
  <span className="persona-halo">
    <span className="persona-halo-bloom" />
    <span className="persona-halo-echo" />
    <span className="persona-halo-inner" />
    <span className="persona-halo-track" />
    <span className="persona-halo-ring" />
    <span className="persona-halo-comet" />
  </span>
);

const PersonaGlint = () => (
  <>
    <span className="persona-glint-glow" />
    <span className="persona-glint-spark [--persona-p:1] [--persona-s:0.2] [--persona-x:29cqi] [--persona-y:-28cqi]" />
    <span className="persona-glint-spark [--persona-p:-1] [--persona-s:0.13] [--persona-x:-28cqi] [--persona-y:27cqi]" />
    <span className="persona-glint-orbit">
      <span className="persona-glint-orbiter [--persona-p:1]" />
      <span className="persona-glint-orbiter [--persona-p:-1]" />
    </span>
    <span className="persona-glint-star" />
  </>
);

const PersonaCommand = () => (
  <span className="persona-command">
    <span className="persona-command-prompt" />
    <span className="persona-command-cursor">
      {CELLS.map((cell) => (
        <span className={cn("persona-command-cell", cell)} key={cell} />
      ))}
    </span>
  </span>
);

/**
 * An animated avatar for an assistant that shows what it's doing. Drawn
 * in CSS from the theme's tokens: no canvas, no file to load. One clock
 * drives every layer; the state eases the layers' size, light and pace,
 * so a change of state blends. Under reduced motion each state holds a
 * still pose. It's an image to assistive tech, named for its state
 * ("Assistant is thinking").
 *
 * @cssvar --persona-ink The colour the ripples and glow are drawn in (the foreground; the primary for `mana` and `opal`).
 */
export const Persona = (props: PersonaProps) => {
  const {
    state = "idle",
    variant = "obsidian",
    onReady,
    className,
    "aria-label": ariaLabel,
    ...rest
  } = props;

  // Once, on mount, as AI SDK Elements' onReady fires once.
  useEffect(() => {
    onReady?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      aria-label={ariaLabel ?? `Assistant is ${state}`}
      className={cn(
        "persona relative isolate size-16 shrink-0 select-none motion-safe:animate-persona-clock",
        className
      )}
      data-slot="persona"
      data-state={state}
      data-variant={variant}
      role="img"
      {...rest}
    >
      <div
        aria-hidden="true"
        className="persona-scene"
        data-slot="persona-scene"
      >
        <PersonaRipples />
        {variant === "obsidian" ? <PersonaObsidian /> : null}
        {variant === "mana" ? <PersonaMana /> : null}
        {variant === "opal" ? <PersonaOpal /> : null}
        {variant === "halo" ? <PersonaHalo /> : null}
        {variant === "glint" ? <PersonaGlint /> : null}
        {variant === "command" ? <PersonaCommand /> : null}
      </div>
    </div>
  );
};
