!macro NEXUSDESK_REMOVE_BUNDLED_MODELS
  Delete "$INSTDIR\resources\ocr\ch_PP-OCRv4_det_infer.onnx"
  Delete "$INSTDIR\resources\ocr\ch_PP-OCRv4_rec_infer.onnx"
  Delete "$INSTDIR\resources\ocr\cls.onnx"
  Delete "$INSTDIR\resources\ocr\keys.txt"
  Delete "$INSTDIR\resources\ocr\LICENSE"
  Delete "$INSTDIR\resources\ocr\SHA256SUMS"
  RMDir "$INSTDIR\resources\ocr"
  RMDir "$INSTDIR\resources"
  Delete "$INSTDIR\models\sensevoice-small\2365baeacb507f821a0c8120fcee3d484dba7a07\model.int8.onnx"
  Delete "$INSTDIR\models\sensevoice-small\2365baeacb507f821a0c8120fcee3d484dba7a07\tokens.txt"
  RMDir "$INSTDIR\models\sensevoice-small\2365baeacb507f821a0c8120fcee3d484dba7a07"
  RMDir "$INSTDIR\models\sensevoice-small"
  RMDir "$INSTDIR\models"
!macroend

!include "${__FILEDIR__}\installer-hooks.nsh"
