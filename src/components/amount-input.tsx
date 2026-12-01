"use client";

import { useEffect, useRef, type ComponentProps, type ChangeEvent, type KeyboardEvent } from "react";
import { amountCaretPosition, amountDigits, formatAmountInput } from "@/lib/amount-input";

type AmountInputProps = Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "onKeyDown" | "inputMode"> & {
  value: string;
  onValueChange: (digits: string) => void;
};

/** A numeric text input with grouping separators and stable mid-string edits. */
export function AmountInput({ value, onValueChange, ...props }: AmountInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingFrame = useRef<number | null>(null);

  useEffect(() => () => {
    if (pendingFrame.current !== null) window.cancelAnimationFrame(pendingFrame.current);
  }, []);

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
    const caret = event.currentTarget.selectionStart ?? displayed.length;
    update(amountDigits(displayed), amountDigits(displayed.slice(0, caret)).length);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const start = input.selectionStart;
    if (start === null || start !== input.selectionEnd) return;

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
      value={formatAmountInput(value)}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
    />
  );
}
