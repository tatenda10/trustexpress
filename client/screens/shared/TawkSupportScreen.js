import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { useAuth } from '../../auth/AuthProvider';
import { getTawkSupportSession } from '../../api';
import { PRIMARY_BLUE } from '../../constants/colors';
import SupportChatScreen from './SupportChatScreen';

export default function TawkSupportScreen(props) {
  const { navigation } = props;
  const { getToken } = useAuth();
  const [loading, setLoading] = useState(true);
  const [sessionUrl, setSessionUrl] = useState('');
  const [useFallback, setUseFallback] = useState(false);
  const [error, setError] = useState('');

  const loadSession = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const token = await getToken();
      const result = await getTawkSupportSession(token);
      if (!result?.enabled || !result?.url) {
        setUseFallback(true);
        return;
      }
      setSessionUrl(result.url);
      setUseFallback(false);
    } catch (loadError) {
      setError(loadError?.message || 'Could not open support chat.');
    } finally {
      setLoading(false);
    }
  }, [getToken]);

  useEffect(() => {
    loadSession();
  }, [loadSession]);

  if (useFallback) return <SupportChatScreen {...props} />;

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="Go back"
          onPress={() => navigation.goBack()}
          style={styles.backButton}
        >
          <Ionicons name="arrow-back" size={26} color="#0f172a" />
        </TouchableOpacity>
        <View style={styles.headerText}>
          <Text style={styles.title}>Support chat</Text>
          <Text style={styles.subtitle}>Trust Express Support</Text>
        </View>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={PRIMARY_BLUE} />
          <Text style={styles.loadingText}>Opening support…</Text>
        </View>
      ) : error ? (
        <View style={styles.center}>
          <Ionicons name="chatbubble-ellipses-outline" size={48} color="#94a3b8" />
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity onPress={loadSession} style={styles.retryButton}>
            <Text style={styles.retryText}>Try again</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setUseFallback(true)} style={styles.fallbackButton}>
            <Text style={styles.fallbackText}>Use Trust Express support</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <WebView
          source={{ uri: sessionUrl }}
          style={styles.webView}
          originWhitelist={['https://*', 'http://*']}
          javaScriptEnabled
          domStorageEnabled
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          setSupportMultipleWindows={false}
          startInLoadingState
          renderLoading={() => (
            <View style={styles.webLoading}>
              <ActivityIndicator size="large" color={PRIMARY_BLUE} />
            </View>
          )}
          onHttpError={() => setError('Support chat could not load. Please try again.')}
          onError={() => setError('Support chat could not connect. Please check your internet connection.')}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#ffffff' },
  header: {
    minHeight: 76,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#e2e8f0',
    backgroundColor: '#ffffff',
  },
  backButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f1f5f9',
    marginRight: 14,
  },
  headerText: { flex: 1 },
  title: { color: '#0f172a', fontSize: 22, fontWeight: '800' },
  subtitle: { color: '#64748b', fontSize: 14, marginTop: 2 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 },
  loadingText: { color: '#64748b', fontSize: 15, marginTop: 14 },
  errorText: { color: '#475569', fontSize: 16, lineHeight: 23, textAlign: 'center', marginTop: 16 },
  retryButton: { marginTop: 22, backgroundColor: PRIMARY_BLUE, borderRadius: 14, paddingVertical: 13, paddingHorizontal: 32 },
  retryText: { color: '#ffffff', fontSize: 16, fontWeight: '700' },
  fallbackButton: { marginTop: 12, paddingVertical: 12, paddingHorizontal: 20 },
  fallbackText: { color: PRIMARY_BLUE, fontSize: 15, fontWeight: '700' },
  webView: { flex: 1, backgroundColor: '#ffffff' },
  webLoading: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ffffff',
  },
});
