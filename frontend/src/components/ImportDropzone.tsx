import { useRef, useState } from 'react'
import { FileUp } from 'lucide-react'

export interface ImportDropzoneProps {
  onFile: (file: File) => void
  onVolumes?: (files: File[]) => void
  disabled?: boolean
}

export const ENCODING_OPTIONS = [
  { value: '', label: '自动检测（推荐）' },
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gb18030', label: 'GB18030 / GBK' },
  { value: 'big5', label: 'Big5' },
]

export const ACCEPTED_SUFFIXES = ['.txt', '.epub']

export function ImportDropzone({ onFile, onVolumes, disabled = false }: ImportDropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  function handleFiles(files: FileList | null) {
    if (files && files.length > 1 && onVolumes) return onVolumes(Array.from(files))
    const file = files?.[0]
    if (file) onFile(file)
  }

  return (
    <div
      className={dragging ? 'ndr-dropzone dragging' : 'ndr-dropzone'}
      data-testid="import-dropzone"
      onDragOver={(event) => {
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        if (!disabled) handleFiles(event.dataTransfer.files)
      }}
    >
      <FileUp size={28} strokeWidth={1.4} aria-hidden="true" />
      <p>拖入 TXT 或 EPUB<br /><span className="hint">{onVolumes ? '多选文件可合并分卷' : '一次选择一本书'}</span></p>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
        title={disabled ? '文件正在导入，请等待完成后再选择新文件。' : undefined}
      >
        选择文件
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple={Boolean(onVolumes)}
        disabled={disabled}
        title={disabled ? '文件正在导入，请等待完成后再选择新文件。' : undefined}
        accept={ACCEPTED_SUFFIXES.join(',')}
        data-testid="import-file-input"
        aria-label="选择 TXT 或 EPUB 文件"
        hidden
        onChange={(event) => {
          handleFiles(event.target.files)
          event.target.value = ''
        }}
      />
    </div>
  )
}
