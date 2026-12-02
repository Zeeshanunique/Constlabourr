import React, { useState, useEffect, useRef } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GluestackUIProvider } from './components/ui/gluestack-ui-provider';
import { LanguageProvider } from './i18n';
import { projectId, publicAnonKey } from './utils/supabase/info';
import {
  View,
  ActivityIndicator,
  Text,
  AppState,
  StyleSheet,
  TouchableOpacity,
  Alert,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { MaterialIcons } from '@expo/vector-icons';
import { AuthNavigator } from './navigation/AuthNavigator';
import { AppNavigator } from './navigation/AppNavigator';
import Toast from 'react-native-toast-message';
import { AppContext, AppContextType, User, supabase } from './context/AppContext';
import { ReferenceDataProvider } from './context/ReferenceDataContext';
import { BrandLogo } from './components/shared/BrandLogo';
import { OfflineBanner } from './components/shared/OfflineBanner';
import { colors } from './styles/theme';
import { normalizePhoneNumber } from './utils/phone';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: any) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: any): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Application initialization error',
    };
  }

  componentDidCatch(error: any, errorInfo: any) {
    console.error('Fatal render error caught by RootErrorBoundary:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <View style={{ flex: 1, backgroundColor: '#0F172A', justifyContent: 'center', alignItems: 'center', padding: 24 }}>
          <MaterialIcons name="warning" size={48} color="#F97316" />
          <Text style={{ color: '#F8FAFC', fontSize: 20, fontWeight: '800', marginTop: 16, marginBottom: 8, textAlign: 'center' }}>
            ConstLabour App Recovery
          </Text>
          <Text style={{ color: '#94A3B8', fontSize: 13, textAlign: 'center', marginBottom: 24, lineHeight: 18 }}>
            {this.state.errorMessage}
          </Text>
          <TouchableOpacity
            style={{ backgroundColor: '#F97316', paddingVertical: 12, paddingHorizontal: 24, borderRadius: 12 }}
            onPress={() => this.setState({ hasError: false, errorMessage: '' })}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Retry Launch</Text>
          </TouchableOpacity>
        </View>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const accessTokenRef = useRef<string | null>(accessToken);
  accessTokenRef.current = accessToken;
  const [isAppLocked, setIsAppLocked] = useState(false);
  const [isAuthenticating, setIsAuthenticating] = useState(false);

  const refreshPromiseRef = useRef<Promise<{ token: string | null; revoked: boolean }> | null>(null);
  const unauthorizedRecoveryRef = useRef<Promise<void> | null>(null);
  const sessionExpiredAlertShownRef = useRef(false);

  const isTokenExpiringSoon = (expiresAt?: number) => {
    if (!expiresAt) return true;
    return expiresAt * 1000 - Date.now() < 60_000;
  };

  const isSessionRevokedError = (error: any): boolean => {
    if (!error) return false;
    const status = error.status;
    if (status === 400 || status === 401 || status === 403) return true;
    const msg = String(error.message || '').toLowerCase();
    return (
      msg.includes('invalid refresh token') ||
      msg.includes('refresh token not found') ||
      msg.includes('already used') ||
      msg.includes('user from sub claim in jwt does not exist') ||
      msg.includes('user banned')
    );
  };

  const ensureFreshSession = async (
    forceRefresh = false
  ): Promise<{ token: string | null; revoked: boolean }> => {
    if (refreshPromiseRef.current) {
      return refreshPromiseRef.current;
    }

    const promise = (async (): Promise<{ token: string | null; revoked: boolean }> => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          return { token: null, revoked: false };
        }

        if (!forceRefresh && session.access_token && !isTokenExpiringSoon(session.expires_at)) {
          return { token: session.access_token, revoked: false };
        }

        const { data: refreshed, error: refreshError } = await supabase.auth.refreshSession();
        if (refreshed?.session?.access_token) {
          sessionExpiredAlertShownRef.current = false;
          setAccessToken(refreshed.session.access_token);
          return { token: refreshed.session.access_token, revoked: false };
        }

        if (isSessionRevokedError(refreshError)) {
          return { token: null, revoked: true };
        }

        // Network/transient failure while refreshing: keep stored session intact so offline users stay logged in
        return { token: session.access_token || null, revoked: false };
      } catch (err: any) {
        if (isSessionRevokedError(err)) {
          return { token: null, revoked: true };
        }
        return { token: accessTokenRef.current, revoked: false };
      } finally {
        refreshPromiseRef.current = null;
      }
    })();

    refreshPromiseRef.current = promise;
    return promise;
  };

  useEffect(() => {
    supabase.auth.startAutoRefresh();

    // 1. Initial boot check
    const initApp = async () => {
      try {
        // Fast-load cached user for instant rendering
        const cachedUserJson = await AsyncStorage.getItem('@constlabour_cached_user');
        if (cachedUserJson) {
          try {
            const parsed = JSON.parse(cachedUserJson);
            setUser(parsed);
          } catch (e) {
            console.error('Error parsing cached user:', e);
          }
        }

        // Check if biometric app lock is enabled
        const lockEnabled = await AsyncStorage.getItem('@constlabour_app_lock');
        if (lockEnabled === 'true' && cachedUserJson) {
          setIsAppLocked(true);
          triggerBiometricUnlock();
        }
      } catch (e) {
        console.error('Initial storage read error:', e);
      }

      await checkSession();
    };

    initApp();

    // 2. AppState change listener (Biometric lock & Supabase token auto-refresh lifecycle)
    const subscription = AppState.addEventListener('change', async (nextState) => {
      if (nextState === 'active') {
        supabase.auth.startAutoRefresh();

        const lockEnabled = await AsyncStorage.getItem('@constlabour_app_lock');
        const cachedUserJson = await AsyncStorage.getItem('@constlabour_cached_user');
        if (lockEnabled === 'true' && cachedUserJson) {
          setIsAppLocked(true);
          triggerBiometricUnlock();
        }

        // Refresh expired/expiring access token cleanly on app resume without forcing logout
        try {
          const { data: { session } } = await supabase.auth.getSession();
          if (session && isTokenExpiringSoon(session.expires_at)) {
            await ensureFreshSession(true);
          }
        } catch (err) {
          console.warn('Foreground token refresh note:', err);
        }
      } else {
        supabase.auth.stopAutoRefresh();
      }
    });

    return () => {
      subscription.remove();
      supabase.auth.stopAutoRefresh();
    };
  }, []);

  // 3. Supabase Auth State Change Listener
  useEffect(() => {
    const { data: { subscription: authListener } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        if (event === 'SIGNED_OUT') {
          setUser(null);
          setAccessToken(null);
          await AsyncStorage.removeItem('@constlabour_cached_user');
        } else if (session?.access_token) {
          sessionExpiredAlertShownRef.current = false;
          setAccessToken(session.access_token);
        }
      }
    );

    return () => {
      authListener?.unsubscribe();
    };
  }, []);

  const triggerBiometricUnlock = async () => {
    try {
      setIsAuthenticating(true);
      const hasHardware = await LocalAuthentication.hasHardwareAsync();
      const isEnrolled = await LocalAuthentication.isEnrolledAsync();

      if (!hasHardware || !isEnrolled) {
        // Device lacks biometric/PIN enrollment
        setIsAppLocked(false);
        return;
      }

      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Unlock ConstLabour',
        fallbackLabel: 'Use Device PIN / Password',
        cancelLabel: 'Cancel',
        disableDeviceFallback: false,
      });

      if (result.success) {
        setIsAppLocked(false);
      }
    } catch (error) {
      console.error('Biometric authentication error:', error);
    } finally {
      setIsAuthenticating(false);
    }
  };

  const checkSession = async () => {
    try {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error) throw error;

      if (session) {
        const { token: freshToken, revoked } = await ensureFreshSession(
          isTokenExpiringSoon(session.expires_at)
        );
        if (revoked) {
          await logout(true);
          return;
        }
        const activeToken = freshToken || session.access_token;
        if (activeToken) {
          setAccessToken(activeToken);
          await fetchUserProfile(activeToken);
        }
      } else {
        // No persisted supabase session, clear cached user
        setUser(null);
        setAccessToken(null);
        await AsyncStorage.removeItem('@constlabour_cached_user');
      }
    } catch (error) {
      console.error('Session check error:', error);
    } finally {
      setLoading(false);
    }
  };

  const fetchUserProfile = async (token: string, isSilentCheck = false, hasRetriedRefresh = false) => {
    try {
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-689d7d60/auth/profile`,
        {
          headers: {
            'Authorization': `Bearer ${token}`,
          },
        }
      );

      if (response.status === 401) {
        if (!hasRetriedRefresh) {
          const { token: refreshedToken, revoked } = await ensureFreshSession(true);
          if (refreshedToken && refreshedToken !== token) {
            await fetchUserProfile(refreshedToken, isSilentCheck, true);
            return;
          }
          if (!revoked) {
            return;
          }
        }
        await handleUnauthorized('Your session has expired. Please log in again.');
        return;
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('Profile fetch error details:', errorData);
        throw new Error(errorData.error || 'Failed to fetch user profile');
      }

      const data = await response.json();
      const profile = data.profile;

      setUser(profile);
      await AsyncStorage.setItem('@constlabour_cached_user', JSON.stringify(profile));
    } catch (error: any) {
      console.error('Error fetching user profile:', error);
      if (!isSilentCheck) {
        // Keep cached user intact during offline/network errors
        const cached = await AsyncStorage.getItem('@constlabour_cached_user');
        if (cached) {
          try {
            setUser(JSON.parse(cached));
          } catch {}
        }
      }
    }
  };

  const handleLogin = async (email: string, password: string) => {
    try {
      const cleanEmail = email.trim().toLowerCase();

      const { data, error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });

      if (error) {
        console.error('Login error details:', error);
        throw error;
      }

      if (data.session?.access_token) {
        setAccessToken(data.session.access_token);

        // Immediate user transition to prevent login screen stalling
        const immediateUser: User = {
          id: data.user.id,
          email: data.user.email || '',
          role: (data.user.user_metadata?.role as any) || 'contractor',
          name: data.user.user_metadata?.name || data.user.email || 'User',
        };
        setUser(immediateUser);
        await AsyncStorage.setItem('@constlabour_cached_user', JSON.stringify(immediateUser));

        Toast.show({
          type: 'success',
          text1: 'Success',
          text2: 'Login successful!',
        });

        // Non-blocking background sync for fresh complete profile
        fetchUserProfile(data.session.access_token, true).catch((err) => {
          console.warn('Background profile refresh note:', err);
        });
      }
    } catch (error: any) {
      console.error('Login error:', error);
      const errorMessage = error.message || 'Login failed';
      
      if (errorMessage.includes('Invalid login credentials')) {
        Toast.show({
          type: 'error',
          text1: 'Login Failed',
          text2: 'Invalid email or password. Please check your credentials.',
        });
      } else if (errorMessage.includes('Email not confirmed')) {
        Toast.show({
          type: 'error',
          text1: 'Email Not Verified',
          text2: 'Please verify your email address.',
        });
      } else {
        Toast.show({
          type: 'error',
          text1: 'Login Failed',
          text2: errorMessage,
        });
      }
      throw error;
    }
  };

  const handleLoginWithPhone = async (phone: string, password: string) => {
    try {
      const cleanPhone = normalizePhoneNumber(phone);
      if (cleanPhone.length !== 10) {
        throw new Error('Please enter a valid 10-digit mobile number');
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-689d7d60/auth/login-phone`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${publicAnonKey}`,
          },
          body: JSON.stringify({ phone: cleanPhone, password }),
        }
      );

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Login failed');
      }

      if (data.session?.access_token) {
        await supabase.auth.setSession(data.session);
        setAccessToken(data.session.access_token);

        // Construct user profile from backend response
        const activeUser: User = {
          id: data.profile?.id || data.session.user?.id,
          email: data.profile?.email || data.session.user?.email || `${cleanPhone}@constlabour.com`,
          role: (data.profile?.role as any) || (data.session.user?.user_metadata?.role as any) || 'contractor',
          name: data.profile?.name || data.session.user?.user_metadata?.name || 'Contractor',
          phone: data.profile?.phone || cleanPhone,
          contractorId: data.profile?.contractorId,
          upiId: data.profile?.upiId,
        };

        // CRITICAL: Immediately update user state so navigation unmounts AuthNavigator and enters Dashboard
        setUser(activeUser);
        await AsyncStorage.setItem('@constlabour_cached_user', JSON.stringify(activeUser));

        Toast.show({
          type: 'success',
          text1: 'Success',
          text2: 'Login successful!',
        });

        // Non-blocking background sync
        fetchUserProfile(data.session.access_token, true).catch((err) => {
          console.warn('Background profile refresh note:', err);
        });
      } else {
        throw new Error('No session returned from login');
      }
    } catch (error: any) {
      console.error('Phone login error:', error);
      Toast.show({
        type: 'error',
        text1: 'Login Failed',
        text2: error.message || 'Login failed',
      });
      throw error;
    }
  };

  const handleLoginWithOtp = async (_phone: string, _otp: string) => {
    Toast.show({
      type: 'error',
      text1: 'OTP Login Disabled',
      text2: 'Please log in with your mobile number and password.',
    });
    throw new Error('OTP login is temporarily disabled.');
  };

  const handleRegister = async (dataOrEmail: any, password?: string, name?: string, phone?: string) => {
    try {
      let regPayload: any = {};
      if (typeof dataOrEmail === 'object') {
        regPayload = { ...dataOrEmail };
      } else {
        regPayload = { email: dataOrEmail, password, name, phone };
      }

      if (!regPayload.phone || regPayload.phone.replace(/\D/g, '').length !== 10) {
        throw new Error('Mobile number is required and must be exactly 10 digits');
      }
      if (!regPayload.password || regPayload.password.length < 6) {
        throw new Error('Password must be at least 6 characters long');
      }
      if (!regPayload.name) {
        throw new Error('Name is required');
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-689d7d60/auth/register`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${publicAnonKey}`,
          },
          body: JSON.stringify({
            phone: regPayload.phone.replace(/\D/g, '').slice(0, 10),
            password: regPayload.password,
            name: regPayload.name,
            email: regPayload.email ? regPayload.email.trim() : null,
            role: regPayload.role || 'contractor',
          }),
        }
      );

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Registration failed');
      }

      Toast.show({
        type: 'success',
        text1: 'Registration Successful',
        text2: 'Your account is ready. You can now login.',
      });
      return data;
    } catch (error: any) {
      console.error('Registration error:', error);
      Toast.show({
        type: 'error',
        text1: 'Registration Failed',
        text2: error.message || 'Registration failed',
      });
      throw error;
    }
  };

  const logout = async (isForced = false) => {
    try {
      await supabase.auth.signOut().catch(() => {});
      await AsyncStorage.removeItem('@constlabour_cached_user');
      setUser(null);
      setAccessToken(null);
      setIsAppLocked(false);
      if (!isForced) {
        sessionExpiredAlertShownRef.current = false;
        Toast.show({
          type: 'success',
          text1: 'Success',
          text2: 'Logged out successfully',
        });
      }
    } catch (error) {
      console.error('Logout error:', error);
      setUser(null);
      setAccessToken(null);
      setIsAppLocked(false);
    }
  };

  const handleUnauthorized = async (message?: string) => {
    if (unauthorizedRecoveryRef.current) {
      return unauthorizedRecoveryRef.current;
    }

    const recovery = (async () => {
      try {
        const { token: refreshedToken, revoked } = await ensureFreshSession(true);
        if (refreshedToken && !revoked) {
          setAccessToken(refreshedToken);
          return;
        }

        // Only sign out if Supabase explicitly reports the refresh token/session is revoked or absent
        if (revoked) {
          console.warn('Session could not be refreshed and was revoked:', message);
          await logout(true);
          if (!sessionExpiredAlertShownRef.current) {
            sessionExpiredAlertShownRef.current = true;
            Alert.alert(
              'Session Expired',
              message || 'Your session has expired. Please log in again.',
              [{ text: 'OK' }]
            );
          }
        }
      } finally {
        unauthorizedRecoveryRef.current = null;
      }
    })();

    unauthorizedRecoveryRef.current = recovery;
    return recovery;
  };

  const refreshUser = async () => {
    const { token } = await ensureFreshSession();
    const activeToken = token || accessToken;
    if (activeToken) {
      await fetchUserProfile(activeToken);
    }
  };

  if (loading) {
    return (
      <RootErrorBoundary>
        <GestureHandlerRootView style={{ flex: 1 }}>
          <SafeAreaProvider>
            <GluestackUIProvider>
              <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#f8f9fa' }}>
                <ActivityIndicator size="large" color="#2563eb" />
                <Text style={{ marginTop: 16, color: '#717182' }}>Loading...</Text>
              </View>
            </GluestackUIProvider>
          </SafeAreaProvider>
        </GestureHandlerRootView>
      </RootErrorBoundary>
    );
  }

  const contextValue: AppContextType = {
    user,
    accessToken,
    supabase,
    logout,
    handleUnauthorized,
    refreshUser,
    handleLogin,
    handleLoginWithPhone,
    handleLoginWithOtp,
    handleRegister,
  };

  return (
    <RootErrorBoundary>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <LanguageProvider>
            <GluestackUIProvider>
              <AppContext.Provider value={contextValue}>
                <OfflineBanner />
                <ReferenceDataProvider accessToken={accessToken} userId={user?.id}>
                  <NavigationContainer>
                    {!user ? (
                      <AuthNavigator />
                    ) : (
                      <AppNavigator role={user.role} accessToken={accessToken!} />
                    )}
                  </NavigationContainer>
                </ReferenceDataProvider>

                {/* PAYMENT-APP-STYLE BIOMETRIC & PIN APP LOCK OVERLAY */}
                {isAppLocked && user && (
                  <View style={lockStyles.overlay}>
                    <View style={lockStyles.card}>
                      <View style={lockStyles.logoWrapper}>
                        <BrandLogo size={46} variant="light" />
                      </View>

                      <View style={lockStyles.lockIconCircle}>
                        <MaterialIcons name="lock" size={38} color="#F97316" />
                      </View>

                      <Text style={lockStyles.lockTitle}>ConstLabour Secure Lock</Text>
                      <Text style={lockStyles.lockSubtitle}>
                        Logged in as <Text style={{ fontWeight: '700', color: '#F1F5F9' }}>{user.name}</Text>
                      </Text>
                      <Text style={lockStyles.lockInstructions}>
                        Unlock using your Face ID, Fingerprint, or Device PIN to view labor, attendance & wage records.
                      </Text>

                      <TouchableOpacity
                        style={lockStyles.unlockButton}
                        onPress={triggerBiometricUnlock}
                        disabled={isAuthenticating}
                        activeOpacity={0.85}
                      >
                        <MaterialIcons name="fingerprint" size={24} color="#FFFFFF" />
                        <Text style={lockStyles.unlockButtonText}>
                          {isAuthenticating ? 'Authenticating...' : 'Unlock ConstLabour'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={lockStyles.switchAccountBtn}
                        onPress={() => logout(false)}
                        activeOpacity={0.7}
                      >
                        <MaterialIcons name="logout" size={16} color="#94A3B8" />
                        <Text style={lockStyles.switchAccountText}>Switch Account or Log Out</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                )}

                <Toast />
              </AppContext.Provider>
            </GluestackUIProvider>
          </LanguageProvider>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </RootErrorBoundary>
  );
}

const lockStyles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#0F172A',
    zIndex: 99999,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: '#1E293B',
    borderRadius: 24,
    padding: 28,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#334155',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.35,
    shadowRadius: 20,
    elevation: 10,
  },
  logoWrapper: {
    marginBottom: 16,
    alignItems: 'center',
  },
  lockIconCircle: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: 'rgba(249, 115, 22, 0.12)',
    borderWidth: 2,
    borderColor: '#F97316',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 18,
  },
  lockTitle: {
    fontSize: 21,
    fontWeight: '800',
    color: '#F8FAFC',
    marginBottom: 6,
    textAlign: 'center',
  },
  lockSubtitle: {
    fontSize: 14,
    color: '#94A3B8',
    marginBottom: 10,
    textAlign: 'center',
  },
  lockInstructions: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 24,
    paddingHorizontal: 8,
  },
  unlockButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F97316',
    paddingVertical: 14,
    paddingHorizontal: 24,
    borderRadius: 14,
    width: '100%',
    gap: 10,
    shadowColor: '#F97316',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 4,
  },
  unlockButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  switchAccountBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 18,
    paddingVertical: 8,
    gap: 6,
  },
  switchAccountText: {
    color: '#94A3B8',
    fontSize: 13,
    fontWeight: '600',
  },
});
