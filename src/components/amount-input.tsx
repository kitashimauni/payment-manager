"use client";

import { useEffect, useLayoutEffect, useRef, type ComponentProps, type ChangeEvent, type KeyboardEvent } from "react";
import { amountCaretPosition, amountDigits, formatAmountInput } from "@/lib/amount-input";

type AmountInputProps = Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "onKeyDown" | "inputMode"> & {
  value: string;
  onValueChange: (digits: string) => void;
  /** Shrink long values to keep every digit visible inside the home input. */
  fitToWidth?: boolean;
};

/** A numeric text input with grouping separators and stable mid-string edits. */
export function AmountInput({ value, onValueChange, fitToWidth = false, ...props }: AmountInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingFrame = useRef<number | null>(null);

  useEffect(() => () => {
    if (pendingFrame.current !== null) window.cancelAnimationFrame(pendingFrame.current);
  }, []);

  useLayoutEffect(() => {
    if (!fitToWidth) return;
    const input = inputRef.current;
    if (!input) return;

    function fit() {
      // Read the CSS-defined maximum on every pass, not the previous fitted size.
      input!.style.fontSize = "";
      const style = window.getComputedStyle(input!);
      const baseSize = Number.parseFloat(style.fontSize);
      if (!baseSize || input!.clientWidth === 0) return;

      const measure = document.createElement("span");
      measure.textContent = formatAmountInput(value) || input!.placeholder || "0";
      measure.style.position = "fixed";
      measure.style.visibility = "hidden";
      measure.style.whiteSpace = "nowrap";
      measure.style.fontFamily = style.fontFamily;
      measure.style.fontWeight = style.fontWeight;
      measure.style.fontSize = style.fontSize;
      measure.style.letterSpacing = style.letterSpacing;
      measure.style.fontVariantNumeric = style.fontVariantNumeric;
      document.body.appendChild(measure);
      const requiredWidth = measure.getBoundingClientRect().width;
      measure.remove();

      const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      const availableWidth = Math.max(1, input!.clientWidth - padding - 8);
      if (requiredWidth > 0) {
        input!.style.fontSize = `${Math.max(18, Math.min(baseSize, Math.floor(baseSize * availableWidth / requiredWidth)))}px`;
      }
    }

    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(input);
    return () => {
      observer.disconnect();
      input.style.fontSize = "";
    };
  }, [fitToWidth, value]);

  function update(nextDigits: string, digitsBeforeCaret: number) {
    onValueChange(nextDigits);
    if (pendingFrame.current !== null) window.cancelAnimationFrame(pendingFrame.current);

    const displayed = formatAmountInput(nextDigits);
    const cursor = amountCaretPosition(displayed, digitsBeforeCaret);
    pendingFrame.current = window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input && document.activeElement === input && input.value === displayed) {
        input.setSelectionRange(cursor, cursor);
      }
      pendingFrame.current = null;
    });
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    const displayed = event.currentTarget.value;
    // A pasted negative or fractional amount must not silently become a
    // different positive amount. Keep invalid input so the form can reject it.
    if (!/^[0-9,]*$/.test(displayed)) {
      if (pendingFrame.current !== null) window.cancelAnimationFrame(pendingFrame.current);
      pendingFrame.current = null;
      onValueChange(displayed.replace(/,/g, ""));
      return;
    }
    const caret = event.currentTarget.selectionStart ?? displayed.length;
    update(amountDigits(displayed), amountDigits(displayed.slice(0, caret)).length);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const start = input.selectionStart;
    if (start === null || start !== input.selectionEnd || !/^[0-9]*$/.test(value)) return;

    // Deleting a grouping comma should delete the adjacent digit in one press.
    if (event.key === "Backspace" && input.value[start - 1] === ",") {
      event.preventDefault();
      const digitIndex = amountDigits(input.value.slice(0, start)).length - 1;
      update(value.slice(0, digitIndex) + value.slice(digitIndex + 1), digitIndex);
    } else if (event.key === "Delete" && input.value[start] === ",") {
      event.preventDefault();
      const digitIndex = amountDigits(input.value.slice(0, start)).length;
      update(value.slice(0, digitIndex) + value.slice(digitIndex + 1), digitIndex);
    }
  }

  return (
    <input
      {...props}
      ref={inputRef}
      type="text"
      inputMode="numeric"
      value={/^[0-9]*$/.test(value) ? formatAmountInput(value) : value}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
    />
  );
}
