import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { ERGONOMICS, FIELD_COLORS } from '../theme/tokens';

export type FieldButtonVariant = 'primary' | 'secondary' | 'danger' | 'outline';
export type FieldButtonSize = 'standard' | 'large' | 'radar';

export interface FieldButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly variant?: FieldButtonVariant;
  readonly size?: FieldButtonSize;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

const SIZE_MIN_HEIGHT: Record<FieldButtonSize, number> = {
  standard: ERGONOMICS.MIN_TAP_HEIGHT,
  large: ERGONOMICS.PRIMARY_CTA_HEIGHT,
  radar: ERGONOMICS.RADAR_CTA_HEIGHT,
};

export function FieldButton({
  label,
  onPress,
  variant = 'primary',
  size = 'standard',
  disabled = false,
  loading = false,
  style,
  testID,
}: FieldButtonProps): React.JSX.Element {
  const isDisabled = disabled || loading;

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.base,
        { minHeight: SIZE_MIN_HEIGHT[size] },
        variant === 'primary' && styles.primary,
        variant === 'secondary' && styles.secondary,
        variant === 'danger' && styles.danger,
        variant === 'outline' && styles.outline,
        pressed && !isDisabled && styles.pressed,
        isDisabled && styles.disabled,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator
          color={
            variant === 'primary' ? FIELD_COLORS.blackText : FIELD_COLORS.amber
          }
        />
      ) : (
        <Text
          numberOfLines={2}
          style={[
            styles.label,
            size === 'radar' && styles.radarLabel,
            variant === 'primary' && styles.primaryLabel,
            variant === 'secondary' && styles.secondaryLabel,
            variant === 'danger' && styles.dangerLabel,
            variant === 'outline' && styles.outlineLabel,
          ]}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: ERGONOMICS.MIN_TAP_HEIGHT,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: ERGONOMICS.BORDER_WIDTH,
  },
  primary: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  secondary: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderColor: FIELD_COLORS.borderHighContrast,
  },
  danger: {
    backgroundColor: '#2B0B0E',
    borderColor: FIELD_COLORS.dangerRed,
  },
  outline: {
    backgroundColor: FIELD_COLORS.bg,
    borderColor: FIELD_COLORS.amber,
  },
  pressed: {
    opacity: 0.82,
  },
  disabled: {
    opacity: 0.45,
  },
  label: {
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 0.4,
    textAlign: 'center',
  },
  radarLabel: {
    fontSize: 19,
    fontWeight: '900',
    letterSpacing: 0.8,
  },
  primaryLabel: {
    color: FIELD_COLORS.blackText,
  },
  secondaryLabel: {
    color: FIELD_COLORS.text,
  },
  dangerLabel: {
    color: FIELD_COLORS.dangerRed,
  },
  outlineLabel: {
    color: FIELD_COLORS.amber,
  },
});
