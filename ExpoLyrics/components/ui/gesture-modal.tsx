import type { ReactNode } from 'react';
import { Modal, StyleSheet, type ModalProps } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

/**
 * A Modal whose buttons work. A Modal is a window of its own, outside the
 * app's gesture-handler root, and the app's press targets (MotionPressable,
 * NativeTouchable) are gesture-handler touchables: without a root of their
 * own inside the Modal they never receive a press.
 */
export function GestureModal({ children, ...props }: ModalProps & { children?: ReactNode }) {
  return (
    <Modal {...props}>
      <GestureHandlerRootView style={styles.root}>{children}</GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
