import React from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { ModernLabourDashboard } from '../screens/LabourDashboard';
import { WorkerAttendanceTab } from '../features/attendance/WorkerAttendanceTab';
import { WorkerProfileTab } from '../features/profile/WorkerProfileTab';
import { SettingsScreen } from '../screens/SettingsScreen';
import { MaterialIcons } from '@expo/vector-icons';
import { colors, shadows } from '../styles/theme';
import { useTranslation } from '../i18n';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getResponsiveTabBarStyle } from '../utils/navigationBar';

export type LabourTabParamList = {
  Home: { accessToken: string };
  Attendance: { accessToken: string };
  Profile: { accessToken: string };
  Settings: { accessToken: string };
};

const Tab = createBottomTabNavigator<LabourTabParamList>();

export function LabourNavigator({ route, accessToken: propToken }: { route?: any; accessToken?: string }) {
  const accessToken = propToken || route?.params?.accessToken;
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  
  return (
    <Tab.Navigator
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textMuted,
        tabBarAllowFontScaling: true,
        tabBarHideOnKeyboard: true,
        tabBarItemStyle: {
          paddingVertical: 2,
        },
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: '700',
          marginBottom: 3,
        },
        tabBarStyle: getResponsiveTabBarStyle(insets),
      }}
    >
      <Tab.Screen
        name="Home"
        options={{
          tabBarLabel: t('nav.dashboard'),
          tabBarIcon: ({ color, size }) => <MaterialIcons name="dashboard" size={size} color={color} />,
        }}
      >
        {(props) => <ModernLabourDashboard {...props} accessToken={accessToken} />}
      </Tab.Screen>
      <Tab.Screen
        name="Attendance"
        options={{
          tabBarLabel: t('nav.attendance'),
          tabBarIcon: ({ color, size }) => <MaterialIcons name="calendar-month" size={size} color={color} />,
        }}
      >
        {(props) => <WorkerAttendanceTab {...props} accessToken={accessToken} />}
      </Tab.Screen>
      <Tab.Screen
        name="Profile"
        options={{
          tabBarLabel: t('nav.wageSlip'),
          tabBarIcon: ({ color, size }) => <MaterialIcons name="badge" size={size} color={color} />,
        }}
      >
        {(props) => <WorkerProfileTab {...props} accessToken={accessToken} />}
      </Tab.Screen>
      <Tab.Screen
        name="Settings"
        component={SettingsScreen}
        options={{
          tabBarLabel: t('nav.settings'),
          tabBarIcon: ({ color, size }) => <MaterialIcons name="settings" size={size} color={color} />,
        }}
      />
    </Tab.Navigator>
  );
}


