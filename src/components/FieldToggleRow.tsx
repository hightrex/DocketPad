import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ERGONOMICS, FIELD_COLORS } from '../theme/tokens';

export interface FieldToggleRowProps {
  readonly label: string;
  readonly description?: string;
  readonly value: boolean;
  readonly onValueChange: (nextValue: boolean) => void;
  readonly yesLabel?: string;
  readonly noLabel?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
}

export function FieldToggleRow({
  label,
  description,
  value,
  onValueChange,
  yesLabel = 'ON',
  noLabel = 'OFF',
  disabled = false,
  testID,
}: FieldToggleRowProps): React.JSX.Element {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => [
        styles.row,
        value && styles.rowActive,
        pressed && !disabled && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <View style={styles.textColumn}>
        <Text style={styles.label}>{label}</Text>
        {description ? <Text style={styles.description}>{description}</Text> : null}
      </View>

      <View
        style={[
          styles.badge,
          value ? styles.badgeOn : styles.badgeOff,
        ]}
      >
        <Text
          style={[
            styles.badgeText,
            value ? styles.badgeTextOn : styles.badgeTextOff,
          ]}
        >
          {value ? yesLabel : noLabel}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: FIELD_COLORS.surface,
    borderColor: FIELD_COLORS.border,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: ERGONOMICS.SPACING_MD,
    gap: 12,
  },
  rowActive: {
    borderColor: FIELD_COLORS.amber,
  },
  pressed: {
    opacity: 0.85,
  },
  disabled: {
    opacity: 0.45,
  },
  textColumn: {
    flex: 1,
  },
  label: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '800',
  },
  description: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    marginTop: 3,
    fontWeight: '500',
  },
  badge: {
    minWidth: 68,
    minHeight: 40,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  badgeOn: {
    backgroundColor: FIELD_COLORS.amber,
  },
  badgeOff: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
  },
  badgeText: {
    fontSize: 15,
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  badgeTextOn: {
    color: FIELD_COLORS.blackText,
  },
  badgeTextOff: {
    color: FIELD_COLORS.textSecondary,
  },
});
