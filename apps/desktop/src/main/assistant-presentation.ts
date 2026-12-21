import type { AmbientCard, DeviceAmbientCard } from '@codepulse/shared'
type DeskCard = AmbientCard & Pick<DeviceAmbientCard, 'manual'> & { pinned?: true }
/**
 * A temporary display (desk card first, then todos) beats the page the playlist pins, which beats
 * automatic content. IPC clears the previous temporary owner.
 */
export function selectDeskContent(
  todos: DeskCard | undefined,
  ambient: DeskCard | undefined,
): DeskCard | undefined {
  if (ambient?.manual && !ambient.pinned) return ambient
  if (todos?.manual && !todos.pinned) return todos
  return ambient?.manual ? ambient : (todos ?? ambient)
}
