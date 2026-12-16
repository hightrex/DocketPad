import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  Modal,
  PanResponder,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Circle, Line, Polygon } from 'react-native-svg';
import { captureRef, releaseCapture } from 'react-native-view-shot';

import {
  computeArrowProps,
  computeCircleProps,
  DEFAULT_MARKUP_STROKE_WIDTH,
  isMeaningfulMarkupDrag,
  MARKUP_RED,
  type MarkupShape,
  type MarkupTool,
} from '../media/markup';
import { ERGONOMICS, FIELD_COLORS } from '../theme/tokens';
import { FieldButton } from './FieldButton';

export interface PhotoMarkupModalProps {
  readonly visible: boolean;
  readonly imageUri: string | null;
  readonly onCancel: () => void;
  readonly onSaveFlattenedUri: (flattenedUri: string) => Promise<void>;
}

export function PhotoMarkupModal({
  visible,
  imageUri,
  onCancel,
  onSaveFlattenedUri,
}: PhotoMarkupModalProps): React.JSX.Element {
  const [tool, setTool] = useState<MarkupTool>('circle');
  const [shapes, setShapes] = useState<MarkupShape[]>([]);
  const [draftShape, setDraftShape] = useState<MarkupShape | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  const [imageAspectRatio, setImageAspectRatio] = useState<number | null>(null);

  useEffect(() => {
    if (!imageUri || !visible) {
      setImageAspectRatio(null);
      return;
    }
    let active = true;
    Image.getSize(
      imageUri,
      (width, height) => {
        if (active && width > 0 && height > 0) {
          setImageAspectRatio(width / height);
        }
      },
      () => {
        if (active) {
          setImageAspectRatio(null);
        }
      }
    );
    return () => {
      active = false;
    };
  }, [imageUri, visible]);

  const handleStageLayout = (evt: LayoutChangeEvent) => {
    const { width, height } = evt.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setStageSize({ width, height });
    }
  };

  const fittedCanvasStyle = useMemo(() => {
    if (!stageSize || !imageAspectRatio) {
      return styles.canvasFull;
    }
    const stageRatio = stageSize.width / stageSize.height;
    if (imageAspectRatio > stageRatio) {
      return {
        width: stageSize.width,
        height: Math.round(stageSize.width / imageAspectRatio),
      };
    }
    return {
      width: Math.round(stageSize.height * imageAspectRatio),
      height: stageSize.height,
    };
  }, [stageSize, imageAspectRatio]);

  const canvasRef = useRef<View | null>(null);
  const toolRef = useRef<MarkupTool>(tool);
  toolRef.current = tool;
  const draftRef = useRef<MarkupShape | null>(null);
  const shapeCounterRef = useRef(0);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (evt) => {
          const { locationX, locationY } = evt.nativeEvent;
          shapeCounterRef.current += 1;
          const next: MarkupShape = {
            id: `shape-${shapeCounterRef.current}`,
            tool: toolRef.current,
            startX: locationX,
            startY: locationY,
            endX: locationX,
            endY: locationY,
            color: MARKUP_RED,
            strokeWidth: DEFAULT_MARKUP_STROKE_WIDTH,
          };
          draftRef.current = next;
          setDraftShape(next);
        },
        onPanResponderMove: (evt) => {
          const current = draftRef.current;
          if (!current) {
            return;
          }
          const { locationX, locationY } = evt.nativeEvent;
          const updated: MarkupShape = {
            ...current,
            endX: locationX,
            endY: locationY,
          };
          draftRef.current = updated;
          setDraftShape(updated);
        },
        onPanResponderRelease: () => {
          const current = draftRef.current;
          draftRef.current = null;
          setDraftShape(null);
          if (
            current &&
            isMeaningfulMarkupDrag(
              current.startX,
              current.startY,
              current.endX,
              current.endY
            )
          ) {
            setShapes((prev) => [...prev, current]);
          }
        },
        onPanResponderTerminate: () => {
          draftRef.current = null;
          setDraftShape(null);
        },
      }),
    []
  );

  const resetAndClose = () => {
    setShapes([]);
    setDraftShape(null);
    setErrorText(null);
    onCancel();
  };

  const handleSave = async () => {
    if (!canvasRef.current) {
      return;
    }
    setSaving(true);
    setErrorText(null);
    let flattenedUri: string | null = null;
    try {
      flattenedUri = await captureRef(canvasRef, {
        format: 'jpg',
        quality: 0.9,
        result: 'tmpfile',
      });
      await onSaveFlattenedUri(flattenedUri);
      setShapes([]);
      setDraftShape(null);
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : 'Unable to save marked-up photo.'
      );
    } finally {
      if (flattenedUri) {
        try {
          releaseCapture(flattenedUri);
        } catch {
          // Ignore secondary cleanup error if sandbox pipeline already removed tmpfile.
        }
      }
      setSaving(false);
    }
  };

  const renderedShapes = draftShape ? [...shapes, draftShape] : shapes;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={resetAndClose}
    >
      <SafeAreaView style={styles.root}>
        <View style={styles.header}>
          <Text style={styles.title}>RED PHOTO MARKUP</Text>
          <Text style={styles.subtitle}>
            Drag your finger to draw a red {tool === 'circle' ? 'circle' : 'arrow'}
          </Text>
        </View>

        <View style={styles.toolBar}>
          <FieldButton
            label="⭕ CIRCLE"
            variant={tool === 'circle' ? 'primary' : 'secondary'}
            onPress={() => setTool('circle')}
            style={styles.toolButton}
          />
          <FieldButton
            label="➡️ ARROW"
            variant={tool === 'arrow' ? 'primary' : 'secondary'}
            onPress={() => setTool('arrow')}
            style={styles.toolButton}
          />
          <FieldButton
            label="UNDO"
            variant="secondary"
            disabled={shapes.length === 0 || saving}
            onPress={() => setShapes((prev) => prev.slice(0, -1))}
            style={styles.toolButtonSmall}
          />
          <FieldButton
            label="CLEAR"
            variant="danger"
            disabled={shapes.length === 0 || saving}
            onPress={() => setShapes([])}
            style={styles.toolButtonSmall}
          />
        </View>

        <View style={styles.canvasContainer} onLayout={handleStageLayout}>
          <View
            ref={canvasRef}
            collapsable={false}
            style={[styles.canvasCaptureBox, fittedCanvasStyle]}
            {...panResponder.panHandlers}
          >
            {imageUri ? (
              <Image
                source={{ uri: imageUri }}
                style={styles.image}
                resizeMode="contain"
              />
            ) : null}

            <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
              {renderedShapes.map((shape) => {
                if (shape.tool === 'circle') {
                  const circle = computeCircleProps(shape);
                  return (
                    <Circle
                      key={shape.id}
                      cx={circle.cx}
                      cy={circle.cy}
                      r={circle.r}
                      stroke={shape.color}
                      strokeWidth={shape.strokeWidth}
                      fill="none"
                    />
                  );
                }

                const arrow = computeArrowProps(shape);
                return (
                  <React.Fragment key={shape.id}>
                    <Line
                      x1={arrow.x1}
                      y1={arrow.y1}
                      x2={arrow.x2}
                      y2={arrow.y2}
                      stroke={shape.color}
                      strokeWidth={shape.strokeWidth}
                      strokeLinecap="round"
                    />
                    <Polygon
                      points={arrow.headPolygonPoints}
                      fill={shape.color}
                    />
                  </React.Fragment>
                );
              })}
            </Svg>
          </View>
        </View>

        {errorText ? <Text style={styles.errorText}>{errorText}</Text> : null}

        <View style={styles.footer}>
          <FieldButton
            label="CANCEL"
            variant="secondary"
            disabled={saving}
            onPress={resetAndClose}
            style={styles.footerBtn}
          />
          <FieldButton
            label="SAVE MARKUP"
            variant="primary"
            size="large"
            loading={saving}
            disabled={shapes.length === 0 || imageAspectRatio === null}
            onPress={handleSave}
            style={styles.footerBtnWide}
          />
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingBottom: ERGONOMICS.SPACING_MD,
  },
  header: {
    paddingTop: ERGONOMICS.SPACING_XS,
    paddingBottom: ERGONOMICS.SPACING_SM,
  },
  title: {
    color: FIELD_COLORS.amber,
    fontSize: 20,
    fontWeight: '900',
    letterSpacing: 0.6,
  },
  subtitle: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 14,
    fontWeight: '600',
    marginTop: 2,
  },
  toolBar: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_XS,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  toolButton: {
    flex: 1.2,
    paddingHorizontal: 8,
  },
  toolButtonSmall: {
    flex: 0.85,
    paddingHorizontal: 6,
  },
  canvasContainer: {
    flex: 1,
    backgroundColor: '#09090B',
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  canvasCaptureBox: {
    position: 'relative',
    overflow: 'hidden',
  },
  canvasFull: {
    width: '100%',
    height: '100%',
  },
  image: {
    width: '100%',
    height: '100%',
  },
  errorText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    fontWeight: '700',
    marginTop: ERGONOMICS.SPACING_XS,
  },
  footer: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_SM,
    paddingTop: ERGONOMICS.SPACING_SM,
  },
  footerBtn: {
    flex: 1,
  },
  footerBtnWide: {
    flex: 1.5,
  },
});
