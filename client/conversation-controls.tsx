import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Text, View } from "react-native";

export const touchSize = Platform.OS === "web" ? 34 : 44;
export const readingWidth = 780;

export function Action({
  theme, label, icon, iconOnly, disabled, primary, danger, onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  iconOnly?: boolean;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  onPress: () => void;
}) {
  const c = theme.colors;
  const color = disabled ? c.foregroundMuted : primary ? c.accentForeground :
    danger ? c.statusDanger : iconOnly ? c.foregroundMuted : c.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: touchSize, minWidth: touchSize, borderRadius: 8,
        paddingHorizontal: iconOnly ? 0 : primary ? 14 : 8,
        flexDirection: "row", alignItems: "center", gap: 6,
        justifyContent: primary || iconOnly ? "center" : "flex-start",
        backgroundColor: primary && !disabled ? c.accent : pressed || primary ? c.surface2 : undefined,
        opacity: pressed || disabled ? 0.7 : 1,
      })}
    >
      {icon ? <Icon name={icon} color={color} size={iconOnly ? 18 : 15} /> : null}
      {!iconOnly && (
        <Text style={{ flexShrink: 1, color, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "500" }}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

// A stable profile identity, including for historical replies after a member leaves.
const shapes = [
  "Orbit", "Sparkle", "Compass", "Feather", "Hexagon", "Moon", "Sun", "Leaf",
  "Cloud", "Gem", "Waves", "Flower", "Mountain", "Bird", "Shell", "Flame",
];

export function ProfileMark({ theme, id, small }: { theme: PluginTheme; id: string; small?: boolean }) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  const key = hash >>> 0;
  const c = theme.colors;
  const color = [c.accent, c.statusSuccess, c.foreground, c.statusWarning][(key >>> 8) % 4];
  const size = small ? 26 : 32;
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <View style={{ position: "absolute", width: size, height: size, backgroundColor: color, opacity: 0.12, borderRadius: 10 }} />
      <Icon name={shapes[key % shapes.length]} size={small ? 16 : 19} color={color} />
    </View>
  );
}
