// A pending submit can finish after another dialog has opened, even for the same resource.
// Scope its change handler to one opening without capturing the payload.
export function createModalSession(change: (isOpen: boolean) => void) {
  let current = 0;
  return () => {
    const id = ++current;
    return {
      id,
      onOpenChange: (isOpen: boolean) => {
        if (id === current) change(isOpen);
      },
    };
  };
}
