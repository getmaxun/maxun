import { Model, DataTypes, Optional } from 'sequelize';
import sequelize from '../storage/db';
import { WhereWhatPair } from 'maxun-core';
import { OutputFormats } from '../constants/output-formats';
import type { AiExtractMeta } from '../sdk/aiExtract/pipeline';
import type { ScrapeOptions } from '../utils/scrapeOptions';

interface RobotMeta {
  name: string;
  id: string;
  createdAt: string;
  pairs: number;
  updatedAt: string;
  params: any[];
  type?: 'extract' | 'scrape' | 'crawl' | 'search' | 'doc-extract' | 'doc-parse';
  url?: string;
  formats?: OutputFormats[];
  /** Scrape robots: page options (crawl and search robots keep theirs in the workflow config). */
  scrapeOptions?: ScrapeOptions;
  compareRuns?: boolean;
  isLLM?: boolean;
  prompt?: string;
  promptInstructions?: string;
  promptLlmProvider?: 'anthropic' | 'openai' | 'ollama';
  promptLlmModel?: string;
  promptLlmApiKey?: string;
  promptLlmBaseUrl?: string;
  status?: 'creating' | 'ready' | 'failed';
  /** AI Extract robots: the extraction spec, sample rows and fields not found on the page. */
  aiExtract?: AiExtractMeta;
}

interface RobotWorkflow {
  workflow: WhereWhatPair[];
}

interface WebhookConfig {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
  lastCalledAt?: string | null;
  retryAttempts?: number;
  retryDelay?: number; 
  timeout?: number; 
}

interface RobotAttributes {
  id: string;
  userId?: number;
  recording_meta: RobotMeta;
  recording: RobotWorkflow;
  google_sheet_email?: string | null;
  google_sheet_name?: string | null;
  google_sheet_id?: string | null;
  google_access_token?: string | null;
  google_refresh_token?: string | null;
  airtable_base_id?: string | null; 
  airtable_base_name?: string | null; 
  airtable_table_name?: string | null; 
  airtable_access_token?: string | null; 
  airtable_refresh_token?: string | null; 
  schedule?: ScheduleConfig | null;
  airtable_table_id?: string | null;
  taskade_access_token?: string | null;
  taskade_project_id?: string | null;
  taskade_project_name?: string | null;
  webhooks?: WebhookConfig[] | null; 
}

interface ScheduleConfig {
  runEvery: number;
  runEveryUnit: 'MINUTES' | 'HOURS' | 'DAYS' | 'WEEKS' | 'MONTHS';
  startFrom: 'SUNDAY' | 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY';
  atTimeStart?: string;
  atTimeEnd?: string;
  timezone: string;
  lastRunAt?: Date;
  nextRunAt?: Date;
  dayOfMonth?: string;
  cronExpression?: string;
  schedulerClaimedAt?: Date;
}

interface RobotCreationAttributes extends Optional<RobotAttributes, 'id'> { }

class Robot extends Model<RobotAttributes, RobotCreationAttributes> implements RobotAttributes {
  public id!: string;
  public userId!: number;
  public recording_meta!: RobotMeta;
  public recording!: RobotWorkflow;
  public google_sheet_email!: string | null;
  public google_sheet_name!: string | null;
  public google_sheet_id!: string | null;
  public google_access_token!: string | null;
  public google_refresh_token!: string | null;
  public airtable_base_id!: string | null; 
  public airtable_base_name!: string | null; 
  public airtable_table_name!: string | null; 
  public airtable_access_token!: string | null; 
  public airtable_refresh_token!: string | null; 
  public airtable_table_id!: string | null; 
  public taskade_access_token!: string | null;
  public taskade_project_id!: string | null;
  public taskade_project_name!: string | null;
  public schedule!: ScheduleConfig | null;
  public webhooks!: WebhookConfig[] | null;

  // The Taskade token never leaves the server. Responses carry taskade_connected instead.
  public toJSON<T extends RobotAttributes>(): T {
    const values = { ...super.toJSON() } as Record<string, unknown>;
    values.taskade_connected = Boolean(values.taskade_access_token);
    delete values.taskade_access_token;
    return values as T;
  }
}

Robot.init(
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    userId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    recording_meta: {
      type: DataTypes.JSONB,
      allowNull: false,
    },
    recording: {
      type: DataTypes.JSONB,
      allowNull: false,
    },
    google_sheet_email: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    google_sheet_name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    google_sheet_id: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    google_access_token: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    google_refresh_token: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    airtable_base_id: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    airtable_base_name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    airtable_table_name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    airtable_table_id: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    airtable_access_token: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    airtable_refresh_token: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    taskade_access_token: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    taskade_project_id: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    taskade_project_name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    schedule: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    webhooks: {
      type: DataTypes.JSONB,
      allowNull: true,
      defaultValue: null,
    },
  },
  {
    sequelize,
    tableName: 'robot',
    timestamps: false,
  }
);

export default Robot;