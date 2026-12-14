import type { InputRef, ViewRef } from "nsh";
import { signal, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { Text } from "./Text";
import { resolveScaledTextStyle, uiFontSizeDelta } from "./typography";

export function Input(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  placeholder?: string;
  accessibilityLabel?: string;
  invalid?: boolean;
  autoFocus?: boolean;
  selectTextOnFocus?: boolean;
  multiline?: boolean;
  submitBehavior?: "submit" | "blurAndSubmit" | "newline";
  scrollbar?: boolean;
  returnKeyType?: "next" | "done" | "search";
  testID?: string;
  class?: string;
  ref?: (input: InputRef) => void;
}) {
  return (
    <BaseInput
      ref={props.ref}
      value={props.value}
      onChange={({ value }) => props.onChange(value)}
      onSubmit={() => props.onSubmit?.()}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
      accessibilityState={props.invalid ? { invalid: true } : undefined}
      autoFocus={props.autoFocus}
      selectTextOnFocus={props.selectTextOnFocus}
      multiline={props.multiline}
      submitBehavior={props.submitBehavior}
      scrollbar={props.scrollbar}
      returnKeyType={props.returnKeyType}
      testID={props.testID}
      style={resolveScaledTextStyle(props.class ?? "text-sm", uiFontSizeDelta())}
      class={`h-8 rounded-(--radius) border bg-card px-2.5 text-sm text-foreground placeholder:text-muted-foreground ${
        props.invalid ? "border-destructive" : "border-input focus:border-ring"
      } ${props.class ?? ""}`}
    />
  );
}

export function Field(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  help?: string;
  placeholder?: string;
  masked?: boolean;
  selectTextOnFocus?: boolean;
  returnKeyType?: "next" | "done";
  onSubmit?: () => void;
  testID?: string;
  ref?: (input: InputRef) => void;
}) {
  const line = signal<ViewRef>();
  const message = () => props.error ?? props.help;
  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      <BaseInput
        ref={props.ref}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        placeholder={props.placeholder}
        masked={props.masked}
        selectTextOnFocus={props.selectTextOnFocus}
        accessibilityLabel={props.label}
        accessibilityState={{ invalid: !!props.error }}
        accessibilityDescribedBy={message() ? (line() ?? null) : null}
        returnKeyType={props.returnKeyType}
        testID={props.testID}
        style={resolveScaledTextStyle("text-sm", uiFontSizeDelta())}
        class={`h-8 rounded-(--radius) border bg-card px-2.5 text-sm text-foreground placeholder:text-muted-foreground ${
          props.error ? "border-destructive" : "border-input focus:border-ring"
        }`}
      />
      <If when={message()}>
        <Text
          ref={line}
          class={`text-xs ${props.error ? "text-destructive" : "text-muted-foreground"}`}
        >
          {message()}
        </Text>
      </If>
    </View>
  );
}
