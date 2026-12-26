import type { ComponentProps } from "react";

import type { Drawer } from "@heroui/react";

import { useReducedMotion } from "framer-motion";

// A single transform lets Android WebView composite the slide while React updates the content.
function slide(away: string): ComponentProps<typeof Drawer>["motionProps"] {
  return {
    variants: {
      enter: { transform: "translate3d(0, 0, 0)", transition: { duration: 0.17, ease: [0.2, 0, 0, 1] } },
      exit: { transform: away, transition: { duration: 0.12, ease: [0.4, 0, 1, 1] } },
    },
  };
}

const motions = { left: slide("translate3d(-100%, 0, 0)"), bottom: slide("translate3d(0, 100%, 0)") };

export function usePhoneDrawer(placement: keyof typeof motions) {
  return { disableAnimation: Boolean(useReducedMotion()), motionProps: motions[placement] };
}
