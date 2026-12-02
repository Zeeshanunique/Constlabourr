import React from 'react';
import { createStackNavigator } from '@react-navigation/stack';
import { ContractorNavigator } from './ContractorNavigator';
import { ForemanNavigator } from './ForemanNavigator';
import { LabourNavigator } from './LabourNavigator';
import { ReportsTab } from '../features/reports/ReportsTab';
import { AgreementTab } from '../features/agreements/AgreementTab';
import { UserRole } from '../context/AppContext';

export type AppStackParamList = {
  Contractor: { accessToken: string };
  Foreman: { accessToken: string };
  Labour: { accessToken: string };
  Reports: { accessToken: string };
  Agreements: { accessToken: string };
};

const Stack = createStackNavigator<AppStackParamList>();

export function AppNavigator({ role, accessToken }: { role: UserRole; accessToken: string }) {
  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      {role === 'contractor' && (
        <>
          <Stack.Screen name="Contractor">
            {(props) => <ContractorNavigator {...props} accessToken={accessToken} />}
          </Stack.Screen>
          <Stack.Screen name="Reports">
            {(props) => <ReportsTab {...props} accessToken={accessToken} />}
          </Stack.Screen>
          <Stack.Screen name="Agreements">
            {(props) => <AgreementTab {...props} accessToken={accessToken} />}
          </Stack.Screen>
        </>
      )}
      {role === 'foreman' && (
        <Stack.Screen name="Foreman">
          {(props) => <ForemanNavigator {...props} accessToken={accessToken} />}
        </Stack.Screen>
      )}
      {role === 'labour' && (
        <Stack.Screen name="Labour">
          {(props) => <LabourNavigator {...props} accessToken={accessToken} />}
        </Stack.Screen>
      )}
    </Stack.Navigator>
  );
}

