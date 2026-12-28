import React from 'react';
import { View, Text, StyleSheet } from '@react-pdf/renderer';
import type { ListedFinding } from '../finding-row';
import { slate } from '../theme';
import { SeverityBadge } from './Badge';

const styles = StyleSheet.create({
  tableHeader: {
    backgroundColor: slate[100],
    borderBottomWidth: 1,
    borderBottomColor: slate[300],
    display: 'flex',
    flexDirection: 'row',
  },
  tableRow: {
    borderBottomWidth: 1,
    borderBottomColor: slate[200],
    display: 'flex',
    flexDirection: 'row',
  },
  tableRowAlt: {
    backgroundColor: '#f8fafc',
  },
  th: {
    fontSize: 7,
    fontWeight: '700',
    color: slate[600],
    paddingVertical: 6,
    paddingHorizontal: 8,
    fontFamily: 'Inter',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  td: {
    fontSize: 8,
    paddingVertical: 7,
    paddingHorizontal: 8,
    fontFamily: 'Inter',
    color: slate[800],
  },
  tdMono: {
    fontFamily: 'JetBrains Mono',
    fontSize: 8,
  },
  badgeCell: {
    display: 'flex',
    justifyContent: 'center',
  },
});

/** Findings as one row each. */
export const FindingsTable: React.FC<{ findings: ListedFinding[] }> = ({ findings }) => (
  <View>
    <View style={styles.tableHeader}>
      <Text style={[styles.th, { width: '28%' }]}>Vulnerability</Text>
      <Text
        style={[
          styles.th,
          { width: '18%', textAlign: 'center' as const },
        ]}
      >
        Severity
      </Text>
      <Text
        style={[
          styles.th,
          { width: '8%', textAlign: 'center' as const },
        ]}
      >
        CVSS
      </Text>
      <Text style={[styles.th, { width: '30%' }]}>Affected Asset</Text>
      <Text style={[styles.th, { width: '16%' }]}>Discovered</Text>
    </View>
    {findings.map((f, i) => (
      <View
        key={i}
        wrap={false}
        style={[styles.tableRow, ...(i % 2 === 1 ? [styles.tableRowAlt] : [])]}
      >
        <Text style={[styles.td, { width: '28%' }]}>{f.title}</Text>
        <View
          style={[
            styles.td,
            styles.badgeCell,
            { width: '18%' },
          ]}
        >
          <SeverityBadge severity={f.severity} />
        </View>
        <View
          style={[
            styles.td,
            styles.tdMono,
            styles.badgeCell,
            { width: '8%' },
          ]}
        >
          <Text style={{ textAlign: 'center' }}>{f.cvss}</Text>
        </View>
        <View
          style={[
            styles.td,
            styles.tdMono,
            styles.badgeCell,
            { width: '30%' },
          ]}
        >
          <Text>{f.asset}</Text>
        </View>
        <View
          style={[
            styles.td,
            styles.badgeCell,
            { width: '16%' },
          ]}
        >
          <Text style={{ fontSize: 7, color: slate[500] }}>{f.discovered}</Text>
        </View>
      </View>
    ))}
  </View>
);
