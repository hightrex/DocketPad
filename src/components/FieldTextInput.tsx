import React, { useState } from 'react';
import {
  StyleSheet,
  Text,
  TextInput,
  View,
  type KeyboardTypeOptions,
  type ReturnKeyTypeOptions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { ERGONOMICS, FIELD_COLORS } from '../theme/tokens';

export interface FieldTextInputProps {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly maxLength: number;
  readonly placeholder?: string;
  readonly helperText?: string;
  readonly error?: string;
  readonly multiline?: boolean;
  readonly minInputHeight?: number;
  readonly keyboardType?: KeyboardTypeOptions;
  readonly autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
  readonly autoCorrect?: boolean;
  readonly spellCheck?: boolean;
  /**
   * Disables OS keyboard predictive learning, spell-check, and autofill caching for sensitive PII / financial fields.
   */
  readonly sensitive?: boolean;
  readonly secureTextEntry?: boolean;
  readonly returnKeyType?: ReturnKeyTypeOptions;
  readonly onBlur?: () => void;
  readonly containerStyle?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

export function FieldTextInput({
  label,
  value,
  onChangeText,
  maxLength,
  placeholder,
  helperText,
  error,
  multiline = false,
  minInputHeight,
  keyboardType = 'default',
  autoCapitalize = 'sentences',
  autoCorrect = true,
  spellCheck = true,
  sensitive = false,
  secureTextEntry = false,
  returnKeyType,
  onBlur,
  containerStyle,
  testID,
}: FieldTextInputProps): React.JSX.Element {
  const [focused, setFocused] = useState(false);

  const resolvedMinHeight =
    minInputHeight ?? (multiline ? 140 : ERGONOMICS.MIN_TAP_HEIGHT);

  const effectiveAutoCorrect = sensitive ? false : autoCorrect;
  const effectiveSpellCheck = sensitive ? false : spellCheck;

  return (
    <View style={[styles.container, containerStyle]}>
      <View style={styles.labelRow}>
        <Text style={styles.label}>{label}</Text>
        <Text style={styles.counter}>
          {value.length}/{maxLength}
        </Text>
      </View>

      <TextInput
        testID={testID}
        value={value}
        onChangeText={onChangeText}
        maxLength={maxLength}
        placeholder={placeholder}
        placeholderTextColor="#A1A1AA"
        multiline={multiline}
        textAlignVertical={multiline ? 'top' : 'center'}
        keyboardType={keyboardType}
        autoCapitalize={autoCapitalize}
        autoCorrect={effectiveAutoCorrect}
        spellCheck={effectiveSpellCheck}
        secureTextEntry={secureTextEntry}
        textContentType={secureTextEntry || sensitive ? 'none' : undefined}
        autoComplete={sensitive || secureTextEntry ? 'off' : undefined}
        importantForAutofill={sensitive || secureTextEntry ? 'no' : 'auto'}
        returnKeyType={returnKeyType}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          onBlur?.();
        }}
        style={[
          styles.input,
          { minHeight: resolvedMinHeight },
          multiline && styles.multilineInput,
          focused && styles.focusedInput,
          Boolean(error) && styles.errorInput,
        ]}
      />

      {error ? (
        <Text style={styles.errorText}>{error}</Text>
      ) : helperText ? (
        <Text style={styles.helperText}>{helperText}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  labelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: ERGONOMICS.SPACING_XS,
  },
  label: {
    color: FIELD_COLORS.text,
    fontSize: 15,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  counter: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  input: {
    backgroundColor: FIELD_COLORS.surface,
    color: FIELD_COLORS.text,
    borderColor: FIELD_COLORS.border,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 17,
    fontWeight: '600',
  },
  multilineInput: {
    paddingTop: 14,
    paddingBottom: 14,
    lineHeight: 24,
  },
  focusedInput: {
    borderColor: FIELD_COLORS.amber,
  },
  errorInput: {
    borderColor: FIELD_COLORS.dangerRed,
  },
  helperText: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    marginTop: 5,
    fontWeight: '500',
  },
  errorText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    marginTop: 5,
    fontWeight: '700',
  },
});
