"use client";

import { createContext, useCallback, useContext, useRef, useState } from "react";
import type { ReactNode } from "react";

type NavigationBlocker = {
  isBlocked: boolean;
  setIsBlocked: (blocked: boolean) => void;
  setBusy: (busy: boolean) => void;
  setDiscardHandler: (handler: (() => void) | null) => void;
  confirmLeave: () => boolean;
};

const NavigationBlockerContext = createContext<NavigationBlocker>({
  isBlocked: false,
  setIsBlocked: () => undefined,
  setBusy: () => undefined,
  setDiscardHandler: () => undefined,
  confirmLeave: () => true,
});

export function NavigationBlockerProvider({ children }: { children: ReactNode }) {
  const [isBlocked, setIsBlocked] = useState(false);
  const busy = useRef(false);
  const discardHandler = useRef<(() => void) | null>(null);

  const setBusy = useCallback((nextBusy: boolean) => {
    // A ref also guards a click before the next React render has committed.
    busy.current = nextBusy;
  }, []);

  const setDiscardHandler = useCallback((handler: (() => void) | null) => {
    discardHandler.current = handler;
  }, []);

  const confirmLeave = useCallback(() => {
    if (busy.current) {
      window.alert("支払い方法の保存処理中です。完了してから移動してください。");
      return false;
    }
    if (!isBlocked) return true;
    if (!window.confirm("支払い方法に未保存の変更があります。変更を破棄して移動しますか？\nキャンセルすると編集を続けられます。")) return false;
    discardHandler.current?.();
    setIsBlocked(false);
    return true;
  }, [isBlocked]);

  return (
    <NavigationBlockerContext.Provider value={{ isBlocked, setIsBlocked, setBusy, setDiscardHandler, confirmLeave }}>
      {children}
    </NavigationBlockerContext.Provider>
  );
}

export function useNavigationBlocker() {
  return useContext(NavigationBlockerContext);
}
